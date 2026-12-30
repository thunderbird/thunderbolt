/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import type { AdminOrgAgent } from '../shared/org-agents'
import type { OrgResourcesResponse } from '../shared/org-resources'
import { adminReadReply, memberInNewGroup, openMemberAgents, uniqueAgentUrl } from './admin/agents'
import { adminTest as test } from './admin/helpers'

/*
 * Org agents end to end: an admin registers an ACP agent on the fake, grants a group, and a member
 * of that group sees it while others don't. The spec checks what the member sees, not a chat: a
 * member's ACP dial goes through the relay, which carries only `wss` and never loopback. The
 * org-wide policies are in admin-agents.policies.spec.ts, which never runs beside this one.
 */

test(
  'an admin registers an agent for a group, whose members see it and others do not',
  { tag: '@narrow' },
  async ({ page, adminApi, memberPage }) => {
    // Two sign-ins and the page loads before and after revocation can take over a minute in Firefox.
    test.slow()
    const [granted, outsider] = await Promise.all([memberInNewGroup(memberPage, adminApi), memberPage()])
    const { title, url } = uniqueAgentUrl()

    await page.goto('/admin/agents')
    await page.getByRole('button', { name: /^(Register Agent|Register your first agent)$/ }).click()
    await page.getByLabel('ACP URL').fill(url)
    await page.getByRole('combobox', { name: 'Add group' }).click()
    await page.getByPlaceholder('Search groups').fill(granted.group.name)
    await page.getByRole('option').filter({ hasText: granted.group.name }).click()
    await page.getByRole('button', { name: 'Register agent' }).last().click()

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

    // The list can show cached rows or appear empty until the member's resources arrive.
    const expectAgentHidden = async (member: Page) => {
      const [reply] = await Promise.all([adminReadReply(member, 'org/resources'), openMemberAgents(member)])
      expect(reply.ok()).toBe(true)
      const resources: OrgResourcesResponse = await reply.json()
      expect(resources.agents.map((agent) => agent.id)).not.toContain(agentId)
      await expect(member.getByRole('button', { name: `Open ${title}`, exact: true })).toHaveCount(0)
    }
    await expectAgentHidden(outsider.page)

    // Taking the grant away hides the agent at the member's next refresh.
    await page.getByRole('radio', { name: 'Details' }).click()
    await page.getByRole('button', { name: `Revoke access for ${granted.group.name}` }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0)

    await expectAgentHidden(granted.page)
  },
)

test('the agent settings open at every width, the phone layout included', { tag: '@narrow' }, async ({ page }) => {
  await page.goto('/admin/agents')
  await page.getByRole('button', { name: 'Agent settings' }).click()
  await expect(page.getByRole('switch', { name: 'Allow personal agents' })).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Built-in Thunderbolt agent' })).toBeVisible()
})
