/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import type { AuditEventPage, UsageMemberPage, UsageQuotaSettings } from '../shared/admin-api'
import { defaultModelOpus55 } from '../shared/defaults/models'
import type { OrgProviderConnection } from '../shared/org-connections'
import type { OrgModel } from '../shared/org-models'
import type { OrgPolicyValues } from '../shared/org-policies'
import { type AdminApiRequest, adminTest as test, escapeRegExp, uniqueName } from './admin/helpers'
import { e2eOrgModelKey, fakeProviderReply } from './fake-provider'
import { collectPageErrors, openSidebarOnMobile, sendChatPrompt } from './helpers'

/*
 * Visibility, rolling limits and resets affect the whole organization. Run these serially after the other admin specs.
 */

test.describe('usage policies', () => {
  test.describe.configure({ mode: 'serial' })

  /** A paid turn can cost less than a cent, so compare amounts in nano-USD. */
  const readUsage = async (adminApi: AdminApiRequest, userId: string) =>
    (await adminApi.request<UsageMemberPage>('GET', `admin/usage-members?userId=${userId}`)).members[0]

  const setShowUsage = async (page: Page, on: boolean) => {
    await page.goto('/admin/usage?tab=settings')
    const toggle = page.getByRole('switch', { name: 'Show usage to members' })
    await expect(toggle).toBeChecked({ checked: !on })
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/v1/admin/policies' && response.request().method() === 'PATCH',
    )
    await toggle.click()
    expect((await saved).ok()).toBe(true)
    await expect(toggle).toBeChecked({ checked: on })
  }

  /**
   * The member's account menu, opened from the sidebar, freshly loaded so it reads the policy as it is now. Waits for
   * the usage read, so an absent usage block means the backend withheld it rather than that it has not loaded yet.
   */
  const openAccountMenu = async (page: Page) => {
    await page.goto('/chats/new')
    // After the navigation, so a read the previous page started can't match and lose its body.
    const usageRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/org/usage')
    await openSidebarOnMobile(page)
    await page.getByRole('button', { name: 'Account menu', exact: true }).click()
    const usage = (await (await usageRead).json()).usage
    return { menu: page.getByRole('dialog', { name: 'Account menu', exact: true }), usage }
  }

  test('a member sees their usage in the account menu only while the admin shows it', async ({
    page,
    adminApi,
    memberPage,
  }) => {
    const pageErrors = collectPageErrors(page)
    const member = await memberPage()
    const memberErrors = collectPageErrors(member.page)
    const { userId } = await adminApi.findMember(member.email)
    await adminApi.request('PUT', 'admin/usage-limits', { target: { kind: 'member', userId }, monthlyLimitCents: 500 })

    const { member_usage_visible: showUsage } = await adminApi.request<OrgPolicyValues>('GET', 'admin/policies')
    try {
      if (showUsage) {
        await setShowUsage(page, false)
      }
      let { menu, usage } = await openAccountMenu(member.page)
      expect(usage).toBeNull()
      await expect(menu.getByText(member.email, { exact: true })).toBeVisible()
      await expect(menu.getByText('Your usage', { exact: true })).toHaveCount(0)
      await member.page.keyboard.press('Escape')

      await setShowUsage(page, true)
      ;({ menu } = await openAccountMenu(member.page))
      await expect(menu.getByText('Your usage', { exact: true })).toBeVisible()
      // Members see the share of each limit, never an amount. The rolling limits count managed models only, and this
      // member has used none, so only the month shows.
      await expect(menu.getByRole('progressbar', { name: 'Monthly limit used' })).toBeVisible()
      await expect(menu.getByRole('progressbar')).toHaveCount(1)
      await expect(menu.getByText('This month')).toBeVisible()
      await expect(menu.getByText(/The monthly limit resets on /)).toBeVisible()
      await expect(menu.getByText(/\$\d/)).toHaveCount(0)
      await member.page.keyboard.press('Escape')

      await setShowUsage(page, false)
      ;({ menu, usage } = await openAccountMenu(member.page))
      expect(usage).toBeNull()
      await expect(menu.getByText(member.email, { exact: true })).toBeVisible()
      await expect(menu.getByText('Your usage', { exact: true })).toHaveCount(0)
    } finally {
      await adminApi.request('PATCH', 'admin/policies', { member_usage_visible: showUsage })
      await adminApi.request('PUT', 'admin/usage-limits', {
        target: { kind: 'member', userId },
        monthlyLimitCents: null,
      })
    }
    expect(memberErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })

  /** Start a paid managed turn with the selected model. */
  const paidTurn = async (page: Page, model: string) => {
    await page.goto('/chats/new')
    await page.getByTestId('model-selector-trigger').click()
    await page.getByRole('button', { name: new RegExp(`^${escapeRegExp(model)}`) }).click()
    await page.keyboard.press('Escape')
    await sendChatPrompt(page, 'Please greet me briefly.')
    await expect(page.getByText(fakeProviderReply, { exact: true })).toBeVisible({ timeout: 30_000 })
  }

  test('an admin resets only the 5-hour quota requested from the account menu', async ({
    page,
    adminApi,
    memberPage,
  }) => {
    const pageErrors = collectPageErrors(page)
    const original = await adminApi.request<UsageQuotaSettings>('GET', 'admin/usage-quotas')
    const { member_usage_visible: showUsage } = await adminApi.request<OrgPolicyValues>('GET', 'admin/policies')
    const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
      provider: 'custom',
      name: uniqueName('Usage provider'),
      url: `http://localhost:${process.env.FAKE_PROVIDER_PORT ?? '9878'}/org/${crypto.randomUUID()}/v1`,
      apiKey: e2eOrgModelKey,
    })
    try {
      // The provider reports 18 tokens. At these prices one turn costs 1.8 cents and reaches only the 5-hour limit.
      // A price outlives its model, so use an upstream id no other spec prices.
      const {
        items: [model],
      } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
        providerConnectionId: connection.id,
        models: [
          {
            model: `usage-model-${crypto.randomUUID()}`,
            name: uniqueName('Usage model'),
            prices: { input: 1000, output: 1000 },
          },
        ],
      })
      try {
        if (!showUsage) {
          await setShowUsage(page, true)
        }
        await adminApi.request('PATCH', 'admin/usage-quotas', {
          anonymousFiveHourCents: null,
          anonymousSevenDayCents: null,
          registeredFiveHourCents: null,
          registeredSevenDayCents: null,
        })
        await page.goto('/admin/usage?tab=settings')
        for (const [group, period, amount] of [
          ['Anonymous', '5', '0.25'],
          ['Anonymous', '7', '0.50'],
          ['Registered', '5', '0.01'],
          ['Registered', '7', '2'],
        ]) {
          const window = period === '5' ? '5 hours' : '7 days'
          await page.getByRole('switch', { name: `${group} users, last ${window}` }).click()
          await page
            .getByRole('textbox', { name: `${group} ${period}-${period === '5' ? 'hour' : 'day'} limit in dollars` })
            .fill(amount)
        }
        await page.getByRole('switch', { name: 'Anonymous users, last 7 days' }).click()
        const latestQuotaChange = async () =>
          (await adminApi.request<AuditEventPage>('GET', 'admin/audit-events?action=usage_quota.updated')).events[0]
        // The setup above may have recorded a change of its own.
        const previousChange = await latestQuotaChange()
        await page.getByRole('button', { name: 'Save changes' }).click()
        await expect(page.getByText('Rolling limits saved.')).toBeVisible()
        const savedChange = await latestQuotaChange()
        expect(savedChange.id).not.toBe(previousChange?.id)
        expect(savedChange.changes).toEqual({
          anonymousFiveHourCents: { from: null, to: 25 },
          registeredFiveHourCents: { from: null, to: 1 },
          registeredSevenDayCents: { from: null, to: 200 },
        })
        expect(await adminApi.request('GET', 'admin/usage-quotas')).toEqual({
          anonymousFiveHourCents: 25,
          anonymousSevenDayCents: null,
          registeredFiveHourCents: 1,
          registeredSevenDayCents: 200,
        })
        const member = await memberPage()
        const memberErrors = collectPageErrors(member.page)
        const { userId, name } = await adminApi.findMember(member.email)
        await paidTurn(member.page, model.name)
        const read = () => readUsage(adminApi, userId)
        await expect.poll(async () => (await read()).turns).toBeGreaterThan(0)
        const before = await read()
        expect(BigInt(before.sevenDay?.spentNanoUsd ?? '0')).toBeGreaterThan(0n)
        await member.page.setViewportSize({ width: 400, height: 860 })
        const { menu } = await openAccountMenu(member.page)
        await expect(menu.getByRole('progressbar', { name: '5-hour limit used' })).toBeVisible()
        await expect(menu.getByText(/\$\d/)).toHaveCount(0)
        await menu.getByRole('button', { name: 'Ask for more' }).click()
        await expect(menu.getByText('Request sent', { exact: true })).toBeVisible()
        await page.goto('/admin/usage?tab=limits')
        const row = page
          .getByRole('list', { name: 'Usage requests' })
          .getByRole('listitem')
          .filter({ hasText: member.email })
        await expect(row).toContainText('5-hour limit')
        await row.getByRole('button', { name: `Review request from ${name || member.email}` }).click()
        const dialog = page.getByRole('dialog', { name: `Usage request from ${name || member.email}` })
        await expect(
          dialog.getByText(
            'Resetting gives this member a fresh 5-hour allowance. The limit stays the same for everyone.',
          ),
        ).toBeVisible()
        await dialog.getByRole('button', { name: 'Reset quota' }).click()
        await expect(dialog).toBeHidden()
        await expect(page.getByText(`Quota reset for ${name || member.email}.`)).toBeVisible()
        expect(await read()).toMatchObject({
          fiveHour: { spentNanoUsd: '0', limitCents: 1 },
          sevenDay: before.sevenDay,
          monthToDateNanoUsd: before.monthToDateNanoUsd,
        })
        await page.goto('/admin/audit-log?action=usage_quota.updated')
        await expect(page.getByRole('listitem').filter({ hasText: 'Rolling limits changed' }).first()).toBeVisible()
        expect(memberErrors).toEqual([])
      } finally {
        await adminApi.request('DELETE', `admin/org-models/${model.id}`)
      }
    } finally {
      await Promise.all([
        adminApi.request('PATCH', 'admin/usage-quotas', original),
        adminApi.request('PATCH', 'admin/policies', { member_usage_visible: showUsage }),
        adminApi.request('DELETE', `admin/org-connections/${connection.id}`),
      ])
    }
    expect(pageErrors).toEqual([])
  })

  // Reset times cannot be restored. Keep this last and use only disposable accounts.
  test('an admin resets the 7-day quota and then all quotas for registered users without changing history', async ({
    page,
    adminApi,
    memberPage,
  }) => {
    const pageErrors = collectPageErrors(page)
    const original = await adminApi.request<UsageQuotaSettings>('GET', 'admin/usage-quotas')
    const member = await memberPage()
    const memberErrors = collectPageErrors(member.page)
    const { userId } = await adminApi.findMember(member.email)
    const target = { kind: 'member', userId }
    try {
      await adminApi.request('PATCH', 'admin/usage-quotas', {
        registeredFiveHourCents: 100,
        registeredSevenDayCents: 200,
      })
      await adminApi.request('PUT', 'admin/usage-limits', { target, monthlyLimitCents: 500 })
      await paidTurn(member.page, defaultModelOpus55.name)
      const read = () => readUsage(adminApi, userId)
      await expect.poll(async () => (await read()).turns).toBeGreaterThan(0)
      const before = await read()
      expect(BigInt(before.fiveHour?.spentNanoUsd ?? '0')).toBeGreaterThan(0n)
      expect(BigInt(before.sevenDay?.spentNanoUsd ?? '0')).toBeGreaterThan(0n)
      await page.goto('/admin/usage?tab=settings')
      for (const window of ['Last 7 days', 'All limits']) {
        await page.getByRole('button', { name: "Reset everyone's quota" }).click()
        const dialog = page.getByRole('alertdialog', { name: 'Reset quota for all registered users?' })
        await expect(dialog.getByText('Anonymous users are excluded.')).toBeVisible()
        const confirm = dialog.getByRole('button', { name: 'Reset quota' })
        await expect(confirm).toBeDisabled()
        await dialog.getByRole('radio', { name: window }).check()
        await confirm.click()
        await expect(dialog).toBeHidden()
        await expect(page.getByText('Quota reset for all registered users.')).toBeVisible()
        const after = await read()
        expect(after.monthToDateNanoUsd).toBe(before.monthToDateNanoUsd)
        expect(after.costNanoUsd).toBe(before.costNanoUsd)
        expect(after.sevenDay?.spentNanoUsd).toBe('0')
        expect(after.fiveHour?.spentNanoUsd).toBe(window === 'All limits' ? '0' : before.fiveHour?.spentNanoUsd)
        expect(after.monthQuotaNanoUsd ?? after.monthToDateNanoUsd).toBe(
          window === 'All limits' ? '0' : before.monthToDateNanoUsd,
        )
      }
    } finally {
      await adminApi.request('PATCH', 'admin/usage-quotas', original)
      await adminApi.request('PUT', 'admin/usage-limits', { target, monthlyLimitCents: null })
    }
    expect(memberErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })
})
