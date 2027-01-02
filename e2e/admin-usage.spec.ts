/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import type { UsageMemberPage } from '../shared/admin-api'
import { defaultModelOpus55 } from '../shared/defaults/models'
import type { AdminOrgAgent } from '../shared/org-agents'
import { memberInNewGroup, seedOrgAgent, uniqueAgentUrl } from './admin/agents'
import {
  type AdminApiRequest,
  adminBackendUrl,
  adminTest as test,
  escapeRegExp,
  openAdminRow,
  openMember,
  searchMembers,
} from './admin/helpers'
import { fakeProviderReply } from './fake-provider'
import { collectPageErrors, sendChatPrompt } from './helpers'

/** What the fake ACP agent streams for every prompt (`fakeAcpReplyText` in backend/src/test-utils/fake-acp-agent.ts). */
const fakeAgentReply = 'Hello from the fake agent.'

/** The chat's copy for a turn refused at the monthly usage limit (`error-message.tsx`). */
const monthlyLimitMessage =
  /You've reached your monthly usage limit\. It resets on .+\. Ask your admin if you need more\./

const seededAgents: string[] = []
const limitedMembers: string[] = []

test.afterEach(async ({ adminApi }) => {
  for (const userId of limitedMembers.splice(0)) {
    await adminApi.request('PUT', 'admin/usage-limits', { target: { kind: 'member', userId }, monthlyLimitCents: null })
  }
  for (const agentId of seededAgents.splice(0)) {
    await adminApi.request('DELETE', `admin/org-agents/${agentId}`)
  }
})

/** The open item's panel: the side panel on desktop, its dialog at phone width. */
const panel = (page: Page) => page.getByRole('complementary').or(page.getByRole('dialog'))

/** A limit control's trigger, whose name says whose limit it is and what applies. */
const limitTrigger = (scope: Page | ReturnType<typeof panel>, name: string) =>
  scope.getByRole('button', { name: new RegExp(`^Usage limit for ${escapeRegExp(name)}: `) })

/**
 * Open the limit control `trigger` and save a custom amount, or `null` for the inherited choice ("No limit", or
 * the group's limit for a member in a limited group).
 */
const saveLimit = async (
  page: Page,
  trigger: ReturnType<typeof limitTrigger>,
  name: string,
  dollars: string | null,
) => {
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: `Usage limit for ${name}`, exact: true })
  if (dollars === null) {
    await dialog.getByRole('radio', { name: /^(No limit|Use group limit)/ }).check()
  } else {
    await dialog.getByRole('radio', { name: 'Custom amount', exact: true }).check()
    await dialog.getByRole('textbox', { name: 'Monthly limit in dollars' }).fill(dollars)
  }
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog).toBeHidden()
}

/** Unfold the member page's Turns list, which loads its rows only once open. Waits for the count in its summary. */
const openTurns = (page: Page, timeout?: number) => page.getByText(/^Turns \(.+\)$/).click({ timeout })

/** Open the agent menu of a new chat and pick the button named `buttonName`. */
const chooseAgent = async (page: Page, buttonName: string) => {
  await page.goto('/chats/new')
  await page.getByTestId('agent-selector-trigger').click()
  // The trigger already names the agent once a chat used it, so pick from the menu.
  await page
    .getByRole('dialog', { name: 'Choose agent' })
    .getByRole('button', { name: buttonName, exact: true })
    .click()
}

/** Start a new chat with an org agent. The backend dials it for the member, so no Use Cloud Proxy is needed. */
const pickAgent = async (page: Page, name: string) => {
  await chooseAgent(page, name)
  await expect(page.getByTestId('agent-selector-trigger')).toContainText(name)
}

/** Start a new chat on the managed default model, with the built-in agent that offers it (the app's name and logo). */
const pickManagedModel = async (page: Page) => {
  await chooseAgent(page, 'Thunderbolt Thunderbolt')
  await page.getByTestId('model-selector-trigger').click()
  await page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
  await page.keyboard.press('Escape')
}

/** The member's spend this UTC month, holds included, in nano-dollars, as the admin API reports it. */
const monthToDate = async (adminApi: AdminApiRequest, userId: string) => {
  const { members } = await adminApi.request<UsageMemberPage>('GET', `admin/usage-members?userId=${userId}`)
  return BigInt(members[0].monthToDateNanoUsd)
}

test("a member's chat turn on a managed model shows as their usage row and in the totals", async ({
  page,
  adminApi,
  memberPage,
}) => {
  const pageErrors = collectPageErrors(page)
  const member = await memberPage()
  const memberErrors = collectPageErrors(member.page)
  await pickManagedModel(member.page)
  await sendChatPrompt(member.page, 'Please greet me briefly.')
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
    await openTurns(page, 3_000)
    await expect(reply.first()).toBeVisible({ timeout: 3_000 })
    await expect(turnsTotal).toHaveText(String(await rows.count()), { timeout: 3_000 })
  }).toPass({ timeout: 30_000 })

  await expect(reply.first()).toContainText('Output: 8')
  // The page is the member's own, so its rows leave out their name.
  await expect(reply.first()).not.toContainText(member.email)
  await expect(reply.first()).toContainText('Model')
  await expect(page.getByRole('heading', { name: member.email, level: 2 })).toBeVisible()

  // The Members tab lists them, and their row opens the same detail.
  await page.goto('/admin/usage?tab=members')
  const membersList = page.getByRole('list', { name: 'Members' })
  const memberLink = membersList.getByRole('link').filter({ hasText: member.email })
  const loadMore = page.getByRole('button', { name: 'Load more' })
  await expect(membersList).toBeVisible()
  // The list pages by cost, so on a busy org the member may be past the first page.
  while (!(await memberLink.isVisible()) && (await loadMore.isVisible())) {
    const loaded = await membersList.getByRole('link').count()
    await loadMore.click()
    await expect(membersList.getByRole('link')).not.toHaveCount(loaded)
  }
  await memberLink.click()
  await expect(page).toHaveURL(new RegExp(`[?&]userId=${userId}`))
  await openTurns(page)
  await expect(reply.first()).toBeVisible()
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
  seededAgents.push(agent.id)

  await pickAgent(member.page, agent.name)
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
    await openTurns(page, 3_000)
    await expect(row.first()).toBeVisible({ timeout: 3_000 })
  }).toPass({ timeout: 30_000 })

  await expect(page.getByRole('heading', { name: member.email, level: 2 })).toBeVisible()
  await expect(row.first()).toContainText('Agent')
  // The fake reports 3725 input and 29 output tokens for a turn.
  await expect(row.first()).toContainText('Output: 29')
  expect(memberErrors).toEqual([])
  expect(pageErrors).toEqual([])
})

test('the usage screen shows the totals, switches tabs and periods in the URL', async ({ page }) => {
  const pageErrors = collectPageErrors(page)

  await page.goto('/admin/usage')
  await expect(page.getByRole('heading', { name: 'Usage', exact: true, level: 1 })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Overview', exact: true })).toBeChecked()
  await expect(page.getByRole('group', { name: 'Totals' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Daily cost by agent' })).toBeVisible()
  // Other specs share the database and may have left turns, so either outcome means the screen rendered.
  await expect(
    page
      .getByRole('list', { name: 'Top members' })
      .or(page.getByText('No member used an agent or model in this period.')),
  ).toBeVisible()

  await page.getByRole('radio', { name: 'Members', exact: true }).click()
  await expect(page).toHaveURL(/[?&]tab=members/)
  // Exact, so "Top members" on the overview does not satisfy it before the tab has switched.
  await expect(
    page.getByRole('list', { name: 'Members', exact: true }).or(page.getByText('No usage in this period')),
  ).toBeVisible()

  // The period button names its preset (a one-day range has no dash to match); a preset writes its bounds to the
  // URL and keeps the tab.
  const periodButton = page.getByRole('button', { name: /^Month to date/ })
  await page.getByRole('button', { name: /^Last 30 days/ }).click()
  await page.getByRole('menuitemradio', { name: /^Month to date/ }).click()
  await expect(page).toHaveURL(/[?&]from=[^&]+/)
  await expect(page).toHaveURL(/[?&]period=monthToDate/)
  await expect(page).toHaveURL(/[?&]tab=members/)
  await periodButton.click()
  await expect(page.getByRole('menuitemradio', { name: /^Month to date/ })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')

  await page.getByRole('radio', { name: 'Limits', exact: true }).click()
  await expect(page).toHaveURL(/[?&]tab=limits/)
  await expect(page.getByText("A member's own limit comes first")).toBeVisible()
  await expect(page.getByRole('link', { name: 'Set a group limit' })).toHaveAttribute('href', '/admin/groups')
  await expect(page.getByRole('button', { name: 'Set member limits' })).toBeVisible()
  // The period changes nothing on Limits and Settings, so its menu is not there.
  await expect(periodButton).toHaveCount(0)

  await page.getByRole('radio', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL(/[?&]tab=settings/)
  await expect(page.getByRole('switch', { name: 'Show usage to members' })).toBeVisible()
  await expect(periodButton).toHaveCount(0)

  expect(pageErrors).toEqual([])
})

test("a link with a member in the URL opens that member's usage", async ({ page, adminApi }) => {
  const pageErrors = collectPageErrors(page)
  const member = await adminApi.seedMember()

  await page.goto(`/admin/usage?userId=${member.userId}`)

  await expect(page.getByRole('heading', { name: member.email, level: 2 })).toBeVisible()
  await expect(page.getByText('No monthly limit applies to this member.')).toBeVisible()
  // A member just seeded has made no turns.
  await expect(page.getByText('Turns (0)', { exact: true })).toBeVisible()
  // Opening the list re-reads the report, so wait for the list and the count it settles on.
  await openTurns(page)
  await expect(page.getByText('No matching usage.')).toBeVisible()
  await expect(page.getByText('Turns (0)', { exact: true })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Overview', exact: true })).toHaveCount(0)

  // The limit is edited in place, without leaving the page.
  const trigger = limitTrigger(page, member.email)
  await expect(trigger).toHaveAccessibleName(`Usage limit for ${member.email}: No limit`)
  limitedMembers.push(member.userId)
  await saveLimit(page, trigger, member.email, '5')
  await expect(trigger).toHaveAccessibleName(`Usage limit for ${member.email}: $5 per month`)
  await expect(page.getByText('$5 per month, set on this member.')).toBeVisible()
  expect(pageErrors).toEqual([])
})

test("the member panel's View usage link opens that member's usage", async ({ page, adminApi }) => {
  const pageErrors = collectPageErrors(page)
  const member = await adminApi.seedMember()

  await openMember(page, member.email)
  await page.getByRole('link', { name: 'View usage' }).click()

  await expect(page).toHaveURL(new RegExp(`/admin/usage\\?userId=${member.userId}$`))
  await expect(page.getByRole('heading', { name: member.email, level: 2 })).toBeVisible()
  await openTurns(page)
  await expect(page.getByText('No matching usage.')).toBeVisible()
  expect(pageErrors).toEqual([])
})

test("an admin sets a member's limit from the members list, finds it under Limits, and clears it", async ({
  page,
  adminApi,
}) => {
  const pageErrors = collectPageErrors(page)
  const member = await adminApi.seedMember()
  limitedMembers.push(member.userId)

  await searchMembers(page, member.email)
  const rowTrigger = limitTrigger(page, member.email)
  await expect(rowTrigger).toHaveAccessibleName(`Usage limit for ${member.email}: No limit`)
  await saveLimit(page, rowTrigger, member.email, '12')
  await expect(rowTrigger).toHaveAccessibleName(`Usage limit for ${member.email}: $12 per month`)

  // The panel shows the month's spend against it. The rolling windows count managed models only, and this member
  // has used none, so they get no meters.
  await page.getByText(member.email, { exact: true }).first().click()
  await expect(panel(page).getByText('$0.00 of $12')).toBeVisible()
  await expect(panel(page).getByRole('progressbar')).toHaveCount(1)
  await expect(panel(page).getByRole('progressbar', { name: 'Monthly limit used' })).toBeVisible()

  await page.goto('/admin/usage?tab=limits')
  const memberLimit = page.getByRole('list', { name: 'Member limits' }).getByRole('listitem').filter({
    hasText: member.email,
  })
  await expect(memberLimit).toContainText('$12 per month')
  await memberLimit.getByRole('link', { name: `Edit the limit of ${member.email}`, exact: true }).click()

  await expect(page).toHaveURL(/\/admin\/members$/)
  const panelTrigger = limitTrigger(panel(page), member.email)
  await expect(panelTrigger).toHaveAccessibleName(`Usage limit for ${member.email}: $12 per month`)
  await saveLimit(page, panelTrigger, member.email, null)
  await expect(panelTrigger).toHaveAccessibleName(`Usage limit for ${member.email}: No limit`)

  await page.goto('/admin/usage?tab=limits')
  await expect(page.getByText("A member's own limit comes first")).toBeVisible()
  await expect(page.getByRole('link', { name: `Edit the limit of ${member.email}`, exact: true })).toHaveCount(0)
  expect(pageErrors).toEqual([])
})

test('an admin sets one limit on two members at once from Limits', async ({ page, adminApi }) => {
  const pageErrors = collectPageErrors(page)
  const members = [await adminApi.seedMember(), await adminApi.seedMember()]
  limitedMembers.push(...members.map((member) => member.userId))

  await page.goto('/admin/usage?tab=limits')
  await page.getByRole('button', { name: 'Set member limits' }).click()
  const dialog = page.getByRole('dialog', { name: 'Set member limits' })
  await dialog.getByRole('combobox', { name: 'Add members' }).click()
  for (const member of members) {
    await page.getByPlaceholder('Search by name or email').fill(member.email)
    // The previous results stay listed but disabled until the search settles.
    const option = page.getByRole('option').filter({ hasText: member.email })
    await expect(option).toBeEnabled()
    await option.click()
  }
  await page.keyboard.press('Escape')
  await expect(dialog.getByText('2 of 100 picked')).toBeVisible()
  await dialog.getByRole('textbox', { name: 'Monthly limit in dollars' }).fill('7')
  // Only the body scrolls, so Save stays on screen without scrolling to it, on a phone too.
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeInViewport()
  await save.click()
  await expect(dialog).toBeHidden()

  const memberLimits = page.getByRole('list', { name: 'Member limits' })
  for (const member of members) {
    await expect(memberLimits.getByRole('listitem').filter({ hasText: member.email })).toContainText('$7 per month')
  }
  expect(pageErrors).toEqual([])
})

test("a group's limit set in its panel reaches a member without their own, and Limits links back to it", async ({
  page,
  adminApi,
}) => {
  const pageErrors = collectPageErrors(page)
  const member = await adminApi.seedMember()
  const group = await adminApi.seedGroup({ memberIds: [member.userId] })

  await openAdminRow(page, '/admin/groups', group.name)
  const groupTrigger = limitTrigger(panel(page), group.name)
  await expect(groupTrigger).toHaveAccessibleName(`Usage limit for ${group.name}: No limit`)
  await saveLimit(page, groupTrigger, group.name, '7.5')
  await expect(groupTrigger).toHaveAccessibleName(`Usage limit for ${group.name}: $7.50 per month`)

  // The member has no limit of their own, so the group's applies and says where it comes from.
  await openMember(page, member.email)
  await expect(limitTrigger(panel(page), member.email)).toHaveAccessibleName(
    `Usage limit for ${member.email}: $7.50 from ${group.name}`,
  )
  await expect(panel(page).getByText('$0.00 of $7.50')).toBeVisible()

  await page.goto('/admin/usage?tab=limits')
  const groupLimit = page.getByRole('list', { name: 'Group limits' }).getByRole('listitem').filter({
    hasText: group.name,
  })
  await expect(groupLimit).toContainText('$7.50 per month')
  await groupLimit.getByRole('link', { name: `Edit the limit of ${group.name}`, exact: true }).click()

  await expect(page).toHaveURL(/\/admin\/groups$/)
  await expect(panel(page).getByRole('heading', { name: group.name, exact: true })).toBeVisible()
  await saveLimit(page, groupTrigger, group.name, null)
  await expect(groupTrigger).toHaveAccessibleName(`Usage limit for ${group.name}: No limit`)

  await openMember(page, member.email)
  await expect(limitTrigger(panel(page), member.email)).toHaveAccessibleName(
    `Usage limit for ${member.email}: No limit`,
  )
  expect(pageErrors).toEqual([])
})

/** Start with a new member and set their monthly limit below the cost of their first turn. */
const reachMonthlyLimit = async (
  page: Page,
  adminApi: AdminApiRequest,
  memberPage: Parameters<typeof memberInNewGroup>[0],
) => {
  const member = await memberInNewGroup(memberPage, adminApi)
  const memberErrors = collectPageErrors(member.page)
  const { userId, name } = await adminApi.findMember(member.email)
  limitedMembers.push(userId)
  // Priced so one turn (3725 input and 29 output tokens) costs about 3.8 cents, past the smallest limit of 1 cent.
  const agent = await adminApi.request<AdminOrgAgent>('POST', 'admin/org-agents', {
    url: uniqueAgentUrl().url,
    category: 'sealed',
    grants: [{ localGroupId: member.group.id }],
    prices: { input: 10, output: 10 },
  })
  seededAgents.push(agent.id)

  await pickAgent(member.page, agent.name)
  await sendChatPrompt(member.page, 'Please greet me briefly.')
  await expect(member.page.getByText(fakeAgentReply, { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect.poll(() => monthToDate(adminApi, userId), { timeout: 30_000 }).toBeGreaterThanOrEqual(10_000_000n)

  // The admin sets a limit the member has already spent past.
  await searchMembers(page, member.email)
  const rowTrigger = limitTrigger(page, member.email)
  await saveLimit(page, rowTrigger, member.email, '0.01')
  await expect(rowTrigger).toHaveAccessibleName(`Usage limit for ${member.email}: $0.01 per month`)
  await page.getByText(member.email, { exact: true }).first().click()
  await expect(panel(page).getByText('Limit reached', { exact: true })).toBeVisible()
  return { member, userId, name: name || member.email, agent, memberErrors }
}

test('a member at their monthly limit gets the limit message for a new agent or managed model turn, once', async ({
  page,
  adminApi,
  memberPage,
}) => {
  const pageErrors = collectPageErrors(page)
  const { member, memberErrors, agent } = await reachMonthlyLimit(page, adminApi, memberPage)

  const turnRequests: string[] = []
  member.page.on('request', (request) => {
    const url = request.url()
    if (url.startsWith(adminBackendUrl) && /\/chat\/(completions|v1\/messages)/.test(url)) {
      turnRequests.push(url)
    }
  })

  // The agent socket refuses the prompt before it reaches the agent.
  await pickAgent(member.page, agent.name)
  await sendChatPrompt(member.page, 'Greet me again.')
  await expect(member.page.getByText(monthlyLimitMessage)).toBeVisible({ timeout: 30_000 })
  await expect(member.page.getByText('AI usage limit reached', { exact: true })).toBeVisible()
  await expect(member.page.getByText(fakeAgentReply, { exact: true })).toHaveCount(0)

  // A managed model answers 429 for the month: shown once, never retried.
  await pickManagedModel(member.page)
  await sendChatPrompt(member.page, 'Greet me on the model.')
  await expect(member.page.getByText(monthlyLimitMessage)).toBeVisible({ timeout: 30_000 })
  const sent = turnRequests.length
  expect(sent).toBeGreaterThan(0)
  // A retry would send the turn again and swap the message for a reply; give it the time one would take.
  await member.page.waitForTimeout(5_000)
  expect(turnRequests.length).toBe(sent)
  await expect(member.page.getByText(monthlyLimitMessage)).toBeVisible()
  await expect(member.page.getByText(fakeProviderReply, { exact: true })).toHaveCount(0)
  expect(memberErrors).toEqual([])
  expect(pageErrors).toEqual([])
})

for (const entry of ['member panel', 'usage page']) {
  test(`an admin cancels then confirms a monthly reset from the ${entry}`, async ({ page, adminApi, memberPage }) => {
    const pageErrors = collectPageErrors(page)
    const { member, userId, name, agent, memberErrors } = await reachMonthlyLimit(page, adminApi, memberPage)
    const spent = await monthToDate(adminApi, userId)
    if (entry === 'usage page') {
      await page.goto(`/admin/usage?userId=${userId}`)
    }
    const scope = entry === 'usage page' ? page : panel(page)
    const meter = scope.getByRole('progressbar', { name: 'Monthly limit used' })
    const reset = scope.getByRole('button', { name: 'Reset quota', exact: true })
    const dialog = page.getByRole('alertdialog', { name: `Reset quota for ${name}?` })
    const confirm = dialog.getByRole('button', { name: 'Reset quota' })
    await expect(meter).toHaveAttribute('aria-valuenow', '100')
    await reset.click()
    await expect(confirm).toBeDisabled()
    await dialog.getByRole('radio', { name: 'This month' }).check()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await expect(meter).toHaveAttribute('aria-valuenow', '100')
    await reset.click()
    await expect(confirm).toBeDisabled()
    await dialog.getByRole('radio', { name: 'This month' }).check()
    await confirm.click()
    await expect(dialog).toBeHidden()
    await expect(scope.getByText('Counted toward monthly limit')).toBeVisible()
    await expect(meter).toHaveAttribute('aria-valuenow', '0')
    expect(await monthToDate(adminApi, userId)).toBe(spent)

    await pickAgent(member.page, agent.name)
    await sendChatPrompt(member.page, 'Hello after the reset.')
    await expect(member.page.getByText(fakeAgentReply, { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => monthToDate(adminApi, userId)).toBeGreaterThan(spent)
    await page.goto(`/admin/audit-log?targetType=user&targetId=${userId}`)
    await expect(page.getByRole('listitem').filter({ hasText: 'Usage quota reset' }).first()).toBeVisible()
    expect(memberErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })
}

for (const action of ['Raise limit', 'Dismiss request']) {
  test(`a member asks for more in chat while meters are hidden and an admin selects ${action}`, async ({
    page,
    adminApi,
    memberPage,
  }) => {
    const pageErrors = collectPageErrors(page)
    const { member, userId, name, memberErrors } = await reachMonthlyLimit(page, adminApi, memberPage)
    expect(await adminApi.request('GET', 'admin/policies')).toMatchObject({ member_usage_visible: false })
    await pickManagedModel(member.page)
    await sendChatPrompt(member.page, 'Hello at the limit.')
    await expect(member.page.getByText(monthlyLimitMessage)).toBeVisible()
    await member.page.getByRole('button', { name: 'Ask for more' }).click()
    await expect(member.page.getByText('Request sent', { exact: true })).toBeVisible()

    await page.goto('/admin/usage?tab=limits')
    const review = page
      .getByRole('list', { name: 'Usage requests' })
      .getByRole('listitem')
      .filter({ hasText: member.email })
      .getByRole('button', { name: `Review request from ${name}`, exact: true })
    await review.click()
    const dialog = page.getByRole('dialog', { name: `Usage request from ${name}` })
    await expect(dialog.getByRole('progressbar', { name: 'Monthly limit used' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    )
    if (action === 'Raise limit') {
      await dialog.getByRole('textbox', { name: 'New limit in dollars' }).fill('5')
    }
    await dialog.getByRole('button', { name: action }).click()
    await expect(dialog).toBeHidden()
    await expect(review).toBeHidden()
    await expect(
      page.getByText(action === 'Raise limit' ? 'Limit raised.' : 'Request dismissed.', { exact: true }),
    ).toBeVisible()
    await pickManagedModel(member.page)
    await sendChatPrompt(member.page, 'Hello after review.')
    if (action === 'Raise limit') {
      await expect(member.page.getByText(fakeProviderReply, { exact: true })).toBeVisible({ timeout: 30_000 })
    } else {
      await expect(member.page.getByText(monthlyLimitMessage)).toBeVisible()
      await expect(member.page.getByRole('button', { name: 'Ask for more' })).toBeVisible()
    }
    await page.goto(`/admin/audit-log?targetType=user&targetId=${userId}`)
    await expect(page.getByRole('listitem').filter({ hasText: 'Usage request resolved' }).first()).toBeVisible()
    expect(memberErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })
}
