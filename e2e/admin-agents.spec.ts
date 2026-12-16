/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect } from '@playwright/test'
import type { AdminOrgAgent } from '../shared/org-agents'
import type { OrgResourcesResponse } from '../shared/org-resources'
import {
  memberInNewGroup,
  openMemberAgents,
  orgResourcesReply,
  seedHaystackConnection,
  uniqueAgentUrl,
} from './admin/agents'
import { adminTest as test, uniqueName } from './admin/helpers'
import { collectPageErrors } from './helpers'

/*
 * Org agents end to end: an admin registers an ACP agent on the fake, grants a group, and a member
 * of that group sees it while others don't. A member's chat with such an agent, and the usage it
 * records, are in admin-usage.spec.ts. The org-wide policies are in admin-agents.policies.spec.ts,
 * which runs after every admin spec.
 */

test('an admin registers an agent for a group, whose members see it and others do not', async ({
  page,
  adminApi,
  memberPage,
}) => {
  const granted = await memberInNewGroup(memberPage, adminApi)
  const outsider = await memberPage()
  const { title, url } = uniqueAgentUrl()

  await page.goto('/admin/agents')
  // An empty list offers only the empty state's button, a populated one the header's.
  await page.getByRole('button', { name: /^(Register Agent|Register your first agent)$/ }).click()
  await page.getByLabel('ACP URL').fill(url)
  await page.getByRole('combobox', { name: 'Add group' }).click()
  await page.getByPlaceholder('Search groups').fill(granted.group.name)
  await page.getByRole('option').filter({ hasText: granted.group.name }).click()
  await page.getByRole('button', { name: 'Register agent' }).last().click()

  // Saved with the agent's own name, and its capabilities as the probe found them.
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible({ timeout: 30_000 })
  await page.getByRole('radio', { name: 'Capabilities' }).click()
  for (const capability of ['Ask', 'Code', 'Fast model', 'Deep model']) {
    await expect(page.getByText(capability, { exact: true })).toBeVisible()
  }
  const agentId = (await adminApi.request<{ items: AdminOrgAgent[] }>('GET', 'admin/org-agents')).items.find(
    (agent) => agent.name === title,
  )!.id

  await openMemberAgents(granted.page)
  await expect(granted.page.getByRole('button', { name: `Open ${title}`, exact: true })).toBeVisible()
  await granted.page.goto('/')
  await granted.page.getByTestId('agent-selector-trigger').click()
  await expect(granted.page.getByRole('button', { name: title, exact: true })).toBeVisible()

  // The outsider's reply names no such agent: an empty table renders before the fetch lands.
  const reply = orgResourcesReply(outsider.page)
  await outsider.page.reload()
  const resources = (await (await reply).json()) as OrgResourcesResponse
  expect(resources.agents.map((agent) => agent.id)).not.toContain(agentId)
  await openMemberAgents(outsider.page)
  await expect(outsider.page.getByRole('button', { name: `Open ${title}`, exact: true })).toHaveCount(0)

  // Taking the grant away hides the agent at the member's next refresh.
  await page.getByRole('radio', { name: 'Details' }).click()
  await page.getByRole('button', { name: `Revoke access for ${granted.group.name}` }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0)

  // Wait for the refresh itself: the list renders from the stale local row until it lands.
  const refreshed = orgResourcesReply(granted.page)
  await openMemberAgents(granted.page)
  expect(((await (await refreshed).json()) as OrgResourcesResponse).agents.map((agent) => agent.id)).not.toContain(
    agentId,
  )
  await expect(granted.page.getByRole('button', { name: `Open ${title}`, exact: true })).toHaveCount(0)
})

test('an admin registers a Haystack pipeline for a group, whose members see it and others do not', async ({
  page,
  adminApi,
  memberPage,
}) => {
  const granted = await memberInNewGroup(memberPage, adminApi)
  const outsider = await memberPage()
  const connection = await seedHaystackConnection(adminApi)
  const name = uniqueName('Pipeline')

  await page.goto('/admin/agents')
  await page.getByRole('button', { name: /^(Register Agent|Register your first agent)$/ }).click()
  await page.getByRole('radio', { name: 'Haystack pipeline' }).click()
  await page.getByRole('combobox', { name: 'Connection' }).click()
  await page.getByRole('option', { name: connection.name, exact: true }).click()
  await page.getByLabel('Name', { exact: true }).fill(name)
  await page.getByLabel('Pipeline name').fill('hr-rag')
  await page.getByLabel('Pipeline ID').fill('pipeline-e2e')
  await page.getByRole('combobox', { name: 'Add group' }).click()
  await page.getByPlaceholder('Search groups').fill(granted.group.name)
  await page.getByRole('option').filter({ hasText: granted.group.name }).click()
  await page.getByRole('button', { name: 'Register agent' }).last().click()

  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Prices' })).toHaveCount(0)
  const agentId = (await adminApi.request<{ items: AdminOrgAgent[] }>('GET', 'admin/org-agents')).items.find(
    (agent) => agent.name === name,
  )!.id

  const grantedReply = orgResourcesReply(granted.page)
  await openMemberAgents(granted.page)
  const listed = ((await (await grantedReply).json()) as OrgResourcesResponse).agents.find(
    (agent) => agent.id === agentId,
  )
  expect(listed).toMatchObject({ type: 'managed-acp', url: expect.stringContaining('/v1/haystack/ws?agent=') })
  await expect(granted.page.getByRole('button', { name: `Open ${name}`, exact: true })).toBeVisible()

  const outsiderReply = orgResourcesReply(outsider.page)
  await openMemberAgents(outsider.page)
  const resources = (await (await outsiderReply).json()) as OrgResourcesResponse
  expect(resources.agents.map((agent) => agent.id)).not.toContain(agentId)
  await expect(outsider.page.getByRole('button', { name: `Open ${name}`, exact: true })).toHaveCount(0)
})

test('an admin registers an agent with a price, and reopening it shows the price', async ({ page, adminApi }) => {
  const pageErrors = collectPageErrors(page)
  const { title, url } = uniqueAgentUrl()

  await page.goto('/admin/agents')
  await page.getByRole('button', { name: /^(Register Agent|Register your first agent)$/ }).click()
  await page.getByLabel('ACP URL').fill(url)
  // One price alone is refused before anything is sent.
  await page.getByLabel('Input price').fill('1.5')
  await expect(page.getByText(/Enter input and output prices/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Register agent' }).last()).toBeDisabled()
  await expect(page.getByLabel('Cache read price')).toHaveValue('')
  // The browser keeps what is typed: a decimal comma or a partial exponent is refused, never read as another rate.
  await page.getByLabel('Output price').fill('')
  await page.getByLabel('Input price').fill('')
  for (const mistyped of ['1,5', '1x5', 'abc', '1e']) {
    await page.getByLabel('Input price').fill('')
    await page.getByLabel('Input price').pressSequentially(mistyped)
    await page.getByLabel('Output price').pressSequentially('6')
    await expect(page.getByLabel('Input price')).toHaveValue(mistyped)
    await expect(page.getByText(/Enter input and output prices/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Register agent' }).last()).toBeDisabled()
    await page.getByLabel('Output price').fill('')
  }
  await page.getByLabel('Input price').fill('1.5')
  await page.getByLabel('Output price').fill('6')
  await page.getByLabel('Cache read price').fill('0.15')
  await page.getByRole('button', { name: 'Register agent' }).last().click()
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible({ timeout: 30_000 })

  const saved = (await adminApi.request<{ items: AdminOrgAgent[] }>('GET', 'admin/org-agents')).items.find(
    (agent) => agent.name === title,
  )!
  expect(saved.prices).toEqual({ input: 1.5, output: 6, cacheRead: 0.15 })

  await page.reload()
  await page.getByRole('button', { name: title, exact: true }).click()
  await expect(page.getByLabel('Input price')).toHaveValue('1.5')
  await expect(page.getByLabel('Output price')).toHaveValue('6')
  await expect(page.getByLabel('Cache read price')).toHaveValue('0.15')

  // The same rate with other zeroes is not a change.
  await page.getByLabel('Input price').fill('1.50')
  await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0)

  // A stored price can be zeroed with 0 but not emptied.
  await page.getByLabel('Cache read price').fill('')
  await page.getByLabel('Input price').fill('')
  await page.getByLabel('Output price').fill('')
  await expect(page.getByText(/Enter input and output prices/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled()

  expect(pageErrors).toEqual([])
})

test('the agent settings open at every width, the phone layout included', async ({ page }) => {
  await page.goto('/admin/agents')
  await page.getByRole('button', { name: 'Agent settings' }).click()
  await expect(page.getByRole('switch', { name: 'Allow personal agents' })).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Built-in Thunderbolt agent' })).toBeVisible()
})
