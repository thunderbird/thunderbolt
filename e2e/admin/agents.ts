/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import { fakeAcpAgentPort } from '../fake-acp-agent-port'
import { uniqueName, type AdminApiRequest } from './helpers'

/*
 * Helpers for the org agents specs. Each agent registers at a URL on the fake ACP agent
 * (`fakeAcpAgentPort`), which names it after the URL's last path segment, so every agent gets a
 * name of its own in every project and rerun.
 */

/** A URL on the fake agent whose reported title is unique to this test and rerun. */
export const uniqueAgentUrl = () => {
  const title = `agent-${crypto.randomUUID().slice(0, 8)}`
  return { title, url: `ws://127.0.0.1:${fakeAcpAgentPort}/${title}` }
}

/** The member's settings list, once it has rendered. */
export const openMemberAgents = async (page: Page) => {
  await page.goto('/settings/agents')
  await expect(page.getByTestId('agent-list')).toBeVisible()
}

export const orgResourcesReply = (page: Page) =>
  page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/org/resources')

/** A member signed in in their own browser, in a new group, with the group's id. */
export const memberInNewGroup = async (
  memberPage: () => Promise<{ page: Page; email: string }>,
  adminApi: AdminApiRequest,
) => {
  const member = await memberPage()
  const { userId } = await adminApi.findMember(member.email)
  const group = await adminApi.seedGroup({ name: uniqueName('Agents group'), memberIds: [userId] })
  return { ...member, group }
}
