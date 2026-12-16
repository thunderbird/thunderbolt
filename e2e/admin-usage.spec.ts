/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect } from '@playwright/test'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { memberInNewGroup, seedOrgAgent } from './admin/agents'
import { adminTest as test, openMember } from './admin/helpers'
import { fakeProviderReply } from './fake-provider'
import { collectPageErrors, sendChatPrompt } from './helpers'

/** What the fake ACP agent streams for every prompt (`fakeAcpReplyText` in backend/src/test-utils/fake-acp-agent.ts). */
const fakeAgentReply = 'Hello from the fake agent.'

test("a member's chat turn on a managed model shows as their usage row and in the totals", async ({
  page,
  adminApi,
  memberPage,
}) => {
  const pageErrors = collectPageErrors(page)
  const member = await memberPage()
  const memberErrors = collectPageErrors(member.page)
  await member.page.goto('/chats/new')
  await member.page.getByTestId('model-selector-trigger').click()
  await member.page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
  await member.page.keyboard.press('Escape')
  await member.page.locator('textarea').fill('Please greet me briefly.')
  // At phone width Enter adds a newline, so the Send button.
  await member.page.getByRole('button', { name: 'Send message' }).click()
  await expect(member.page.getByText(fakeProviderReply, { exact: true })).toBeVisible({ timeout: 30_000 })

  const { userId } = await adminApi.findMember(member.email)
  const rows = page.getByRole('listitem').filter({ has: page.locator('time') })
  // The fake provider reports 10 input and 8 output tokens for a reply.
  const reply = rows.filter({ hasText: 'Input: 10' })
  const turnsTotal = page
    .getByRole('group', { name: 'Totals' })
    .locator('div', { has: page.getByText('Turns', { exact: true }) })
    .locator('dd')
  // The turn settles after the reply, so reload until one load shows both its row and its count.
  await expect(async () => {
    await page.goto(`/admin/usage?userId=${userId}`)
    await expect(reply.first()).toBeVisible({ timeout: 3_000 })
    await expect(turnsTotal).toHaveText(String(await rows.count()), { timeout: 3_000 })
  }).toPass({ timeout: 30_000 })

  await expect(reply.first()).toContainText('Output: 8')
  await expect(reply.first()).toContainText(member.email)
  await expect(reply.first()).toContainText('Model')
  expect(memberErrors).toEqual([])
  expect(pageErrors).toEqual([])
})

test("a member's turn with an agent the admin registered shows as their usage row for that agent", async ({
  page,
  adminApi,
  memberPage,
}) => {
  const pageErrors = collectPageErrors(page)
  const member = await memberInNewGroup(memberPage, adminApi)
  const memberErrors = collectPageErrors(member.page)
  const agent = await seedOrgAgent(adminApi, [{ localGroupId: member.group.id }])

  // The backend dials the agent for the member, so this works on every platform without Use Cloud Proxy.
  await member.page.goto('/chats/new')
  await member.page.getByTestId('agent-selector-trigger').click()
  await member.page.getByRole('button', { name: agent.name, exact: true }).click()
  await expect(member.page.getByTestId('agent-selector-trigger')).toContainText(agent.name)
  await sendChatPrompt(member.page, 'Please greet me briefly.')
  await expect(member.page.getByText(fakeAgentReply, { exact: true })).toBeVisible({ timeout: 30_000 })

  const { userId } = await adminApi.findMember(member.email)
  const row = page
    .getByRole('listitem')
    .filter({ has: page.locator('time') })
    .filter({ hasText: agent.name })
  // The turn settles after the reply, so reload until it shows.
  await expect(async () => {
    await page.goto(`/admin/usage?userId=${userId}`)
    await expect(row.first()).toBeVisible({ timeout: 3_000 })
  }).toPass({ timeout: 30_000 })

  await expect(row.first()).toContainText('Agent')
  await expect(row.first()).toContainText(member.email)
  // The fake reports 3725 input and 29 output tokens for a turn.
  await expect(row.first()).toContainText('Output: 29')
  expect(memberErrors).toEqual([])
  expect(pageErrors).toEqual([])
})

test('the usage screen lists turns or says there are none, and a member filter narrows it', async ({
  page,
  adminApi,
}) => {
  const pageErrors = collectPageErrors(page)
  const member = await adminApi.seedMember()

  await page.goto('/admin/usage')
  await expect(page.getByRole('heading', { name: 'Usage', exact: true, level: 1 })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Totals' })).toBeVisible()
  // The shared database may hold turns from other flows, so either outcome is a rendered screen.
  await expect(
    page
      .getByRole('listitem')
      .filter({ has: page.locator('time') })
      .first()
      .or(page.getByText('No usage yet')),
  ).toBeVisible()

  await page.getByRole('combobox', { name: 'Member' }).click()
  await page.getByPlaceholder('Search by name or email').fill(member.email)
  await page.getByRole('option').filter({ hasText: member.email }).click()

  await expect(page).toHaveURL(new RegExp(`[?&]userId=${member.userId}`))
  // A member just seeded has made no turns.
  await expect(page.getByText('No matching usage.')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Member' })).toContainText(member.email)
  expect(pageErrors).toEqual([])
})

test('a link with a member in the URL opens the screen already filtered', async ({ page, adminApi }) => {
  const pageErrors = collectPageErrors(page)
  const member = await adminApi.seedMember()

  await page.goto(`/admin/usage?userId=${member.userId}`)

  await expect(page.getByText('No matching usage.')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Member' })).toContainText(member.email)
  expect(pageErrors).toEqual([])
})

test("the member panel's View usage link opens the screen filtered to that member", async ({ page, adminApi }) => {
  const pageErrors = collectPageErrors(page)
  const member = await adminApi.seedMember()

  await page.goto('/admin/members')
  await openMember(page, member.email)
  await page.getByRole('link', { name: 'View usage' }).click()

  await expect(page).toHaveURL(new RegExp(`/admin/usage\\?userId=${member.userId}$`))
  await expect(page.getByText('No matching usage.')).toBeVisible()
  expect(pageErrors).toEqual([])
})
