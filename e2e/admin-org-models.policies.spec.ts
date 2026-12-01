/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import type { OrgProviderConnection } from '../shared/org-connections'
import type { OrgModel } from '../shared/org-models'
import { adminTest as test, createAdminApiRequest, uniqueName } from './admin/helpers'
import { e2eOrgModelKey, fakeOpenAiModelId } from './fake-provider'

/*
 * The org's model policy, end to end. It is org-wide, so turning it off reaches every other admin
 * spec running at the time. This file runs only in the opt-in `admin-policies` project, in its own
 * invocation, one test at a time.
 */

const fakeProviderPort = process.env.FAKE_PROVIDER_PORT ?? '9878'

test.describe('model policy', () => {
  test.describe.configure({ mode: 'serial' })

  // Restores only this file's policy, even when a test failed.
  test.afterAll(async ({ playwright, adminSession }) => {
    const request = await playwright.request.newContext()
    try {
      await createAdminApiRequest(request, adminSession.token).request('PATCH', 'admin/policies', {
        personal_models_allowed: true,
      })
    } finally {
      await request.dispose()
    }
  })

  /** The member's Models page and picker, mounted: the org model's row and the picker's Organization group. */
  const expectMounted = async (member: Page, modelName: string) => {
    await member.goto('/settings/models')
    await expect(member.getByRole('heading', { name: 'Models', level: 1 })).toBeVisible()
    await expect(member.getByRole('button', { name: `Open ${modelName}`, exact: true })).toBeVisible()
  }

  const openPicker = async (member: Page) => {
    await member.goto('/chats/new')
    await member.getByTestId('model-selector-trigger').click()
    await expect(member.getByText('Organization', { exact: true })).toBeVisible()
  }

  test('turning off personal models hides adding one, at desktop and at 400 px', async ({
    page,
    adminApi,
    memberPage,
  }) => {
    const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
      provider: 'custom',
      name: uniqueName('Org provider'),
      url: `http://localhost:${fakeProviderPort}/org/v1`,
      apiKey: e2eOrgModelKey,
    })
    const modelName = uniqueName('Policy model')
    const {
      items: [model],
    } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
      providerConnectionId: connection.id,
      models: [{ model: fakeOpenAiModelId, name: modelName }],
    })
    try {
      const member = await memberPage()
      const desktop = member.page.viewportSize() ?? { width: 1280, height: 720 }
      // Before the flip, both ways to add a model are there, at both widths.
      for (const viewport of [null, { width: 400, height: 860 }]) {
        if (viewport) {
          await member.page.setViewportSize(viewport)
        }
        await expectMounted(member.page, modelName)
        await expect(member.page.getByRole('button', { name: 'New Model' }).first()).toBeVisible()
        await openPicker(member.page)
        await expect(member.page.getByRole('button', { name: 'Add Model' })).toBeVisible()
        await member.page.keyboard.press('Escape')
      }
      await member.page.setViewportSize(desktop)

      // The admin turns the policy off in the UI.
      await page.goto('/admin/thunderbolt/models')
      await page.getByRole('button', { name: 'Model settings' }).click()
      const toggle = page.getByRole('switch', { name: 'Allow personal models' })
      await expect(toggle).toBeChecked()
      const saved = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/v1/admin/policies' && response.request().method() === 'PATCH',
      )
      await toggle.click()
      expect((await saved).ok()).toBe(true)
      await expect(toggle).not.toBeChecked()
      await page.keyboard.press('Escape')

      const refreshed = member.page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/v1/org/resources',
      )
      await member.page.reload()
      await refreshed

      for (const viewport of [null, { width: 400, height: 860 }]) {
        if (viewport) {
          await member.page.setViewportSize(viewport)
        }
        await expectMounted(member.page, modelName)
        await expect(member.page.getByRole('button', { name: 'New Model' })).toHaveCount(0)
        await openPicker(member.page)
        await expect(member.page.getByRole('button', { name: 'Add Model' })).toHaveCount(0)
        await member.page.keyboard.press('Escape')
      }
    } finally {
      await adminApi.request('DELETE', `admin/org-models/${model.id}`)
      await adminApi.request('DELETE', `admin/org-connections/${connection.id}`)
    }
  })
})
