/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import { defaultModelDeepSeekV41Flash, defaultModelOpus55, defaultModels } from '../shared/defaults/models'
import type { OrgProviderConnection } from '../shared/org-connections'
import type { OrgModel } from '../shared/org-models'
import {
  adminApiBaseUrl,
  adminTest as test,
  type AdminApiRequest,
  createAdminApiRequest,
  uniqueName,
} from './admin/helpers'
import { e2eOrgModelKey, fakeOpenAiModelId } from './fake-provider'

/*
 * The org's model policy and the seeded models, end to end. Both are org-wide: turning the policy
 * off, or a built-in model off or removed, reaches every other admin spec running at the time. This
 * file runs only in the opt-in `admin-policies` project, in its own invocation, one test at a time.
 */

const fakeProviderPort = process.env.FAKE_PROVIDER_PORT ?? '9878'

const opus = defaultModelOpus55
const escapeName = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const opusOption = new RegExp(`^${escapeName(opus.name)}`)
// The other built-in models, any of which stays in the picker once Opus is off.
const otherOption = new RegExp(
  `^(${defaultModels
    .filter(({ id }) => id !== opus.id)
    .map(({ name }) => escapeName(name))
    .join('|')})`,
)

const pathOf = (url: string) => new URL(url).pathname

/** The seeded Opus row, or undefined once it is removed. */
const findOpus = async (adminApi: AdminApiRequest) =>
  (await adminApi.request<{ items: OrgModel[] }>('GET', 'admin/org-models')).items.find(
    ({ name }) => name === opus.name,
  )

/** Opus on and listed again, whatever a test left: on if off, added back on the deployment Anthropic connection if removed. */
const restoreOpus = async (adminApi: AdminApiRequest, upstreamModel?: string) => {
  const row = await findOpus(adminApi)
  if (row) {
    if (!row.enabled) {
      await adminApi.request('PATCH', `admin/org-models/${row.id}`, { enabled: true })
    }
    return
  }
  const { items } = await adminApi.request<{ items: OrgProviderConnection[] }>('GET', 'admin/org-connections')
  const anthropic = items.find(({ provider, origin }) => provider === 'anthropic' && origin === 'deployment')
  if (anthropic && upstreamModel) {
    await adminApi.request('POST', 'admin/org-models', {
      providerConnectionId: anthropic.id,
      models: [{ model: upstreamModel, name: opus.name }],
    })
  }
}

/** Opus's upstream id, read before a test removes its row, so an interrupted run can add it back. */
const opusUpstreamModel: { value?: string } = {}

test.describe('model policy', () => {
  test.describe.configure({ mode: 'serial' })

  // Restores only this file's policy, even when a test failed.
  test.afterAll(async ({ playwright, adminSession }) => {
    const request = await playwright.request.newContext()
    try {
      const adminApi = createAdminApiRequest(request, adminSession.token)
      await adminApi.request('PATCH', 'admin/policies', { personal_models_allowed: true, default_model_id: null })
      await restoreOpus(adminApi, opusUpstreamModel.value)
    } finally {
      await request.dispose()
    }
  })

  /** The member's Models page and picker, mounted: the org model's row and its place in the picker. */
  const expectMounted = async (member: Page, modelName: string) => {
    await member.goto('/settings/models')
    await expect(member.getByRole('heading', { name: 'Models', level: 1 })).toBeVisible()
    await expect(member.getByRole('button', { name: `Open ${modelName}`, exact: true })).toBeVisible()
  }

  const openPicker = async (member: Page, modelName: string) => {
    await member.goto('/chats/new')
    await member.getByTestId('model-selector-trigger').click()
    await expect(member.getByText(modelName, { exact: true }).first()).toBeVisible()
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
    const {
      items: [model],
    } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
      providerConnectionId: connection.id,
      models: [{ model: fakeOpenAiModelId, name: uniqueName('Policy model') }],
    })
    // On a retry the server restores the model the first attempt removed, under its old name.
    const modelName = model.name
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
        await openPicker(member.page, modelName)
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
        await openPicker(member.page, modelName)
        await expect(member.page.getByRole('button', { name: 'Add Model' })).toHaveCount(0)
        await member.page.keyboard.press('Escape')
      }
    } finally {
      await adminApi.request('DELETE', `admin/org-models/${model.id}`)
      await adminApi.request('DELETE', `admin/org-connections/${connection.id}`)
    }
  })

  const openBuiltInPicker = async (member: Page) => {
    await member.goto('/chats/new')
    await member.getByTestId('model-selector-trigger').click()
    await expect(member.getByRole('button', { name: otherOption }).first()).toBeVisible()
  }

  test('turning a seeded model off in the list hides it for members and refuses it, at desktop and at 400 px', async ({
    page,
    request,
    adminApi,
    memberPage,
  }) => {
    const member = await memberPage()
    const desktop = member.page.viewportSize() ?? { width: 1280, height: 720 }
    for (const viewport of [null, { width: 400, height: 860 }]) {
      if (viewport) {
        await member.page.setViewportSize(viewport)
      }
      await openBuiltInPicker(member.page)
      await expect(member.page.getByRole('button', { name: opusOption })).toBeVisible()
      await member.page.keyboard.press('Escape')
    }
    await member.page.setViewportSize(desktop)

    // The admin turns it off in the one Models list, where it sits like any other model.
    const row = await findOpus(adminApi)
    expect(row, 'the seeded Opus row').toBeDefined()
    await page.goto('/admin/thunderbolt/models')
    await expect(page.getByRole('heading', { name: 'Models', level: 1 })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Built-in models' })).toHaveCount(0)
    const toggle = page.getByRole('switch', { name: `Disable ${opus.name}`, exact: true })
    await expect(toggle).toBeChecked()
    const saved = page.waitForResponse(
      (response) =>
        pathOf(response.url()) === `/v1/admin/org-models/${row?.id}` && response.request().method() === 'PATCH',
    )
    await toggle.click()
    expect((await saved).ok()).toBe(true)
    await expect(page.getByRole('switch', { name: `Enable ${opus.name}`, exact: true })).not.toBeChecked()

    const refreshed = member.page.waitForResponse((response) => pathOf(response.url()) === '/v1/org/resources')
    await member.page.reload()
    await refreshed
    for (const viewport of [null, { width: 400, height: 860 }]) {
      if (viewport) {
        await member.page.setViewportSize(viewport)
      }
      await openBuiltInPicker(member.page)
      await expect(member.page.getByRole('button', { name: opusOption })).toHaveCount(0)
      await member.page.keyboard.press('Escape')
    }

    // The server refuses it at once, before any provider call.
    const refused = await request.post(`${adminApiBaseUrl}/chat/v1/messages`, {
      headers: { Authorization: `Bearer ${member.token}`, 'Content-Type': 'application/json' },
      data: { model: opus.model, stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] },
    })
    expect(refused.status()).toBe(404)
    expect(await refused.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
  })

  test('removing a seeded model and adding it back restores the same row', async ({ page, adminApi }) => {
    const row = await findOpus(adminApi)
    expect(row, 'the seeded Opus row').toBeDefined()
    if (!row?.providerConnectionId) {
      throw new Error('the seeded Opus row has no connection')
    }
    opusUpstreamModel.value = row.model
    await page.goto('/admin/thunderbolt/models')
    await page.getByRole('button', { name: `Open ${opus.name}` }).click()
    await page.getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Remove' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
    await expect(page.getByRole('alertdialog')).toBeHidden()
    await expect(page.getByRole('button', { name: `Open ${opus.name}` })).toHaveCount(0)
    expect(await findOpus(adminApi)).toBeUndefined()

    // Added back on its connection, it is the row it was: same id, name and prices.
    const { items } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
      providerConnectionId: row.providerConnectionId,
      models: [{ model: row.model, name: opus.name }],
    })
    expect(items[0]).toMatchObject({ id: row.id, name: row.name, prices: row.prices, visibility: row.visibility })
    await page.reload()
    await expect(page.getByRole('button', { name: `Open ${opus.name}` })).toBeVisible()
  })

  test('changing a model’s visibility in the edit form saves it', async ({ page, adminApi }) => {
    const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
      provider: 'custom',
      name: uniqueName('Org provider'),
      // Another host than the policy test's connection, which adding it back would restore with its model.
      url: `http://127.0.0.1:${fakeProviderPort}/org/v1`,
      apiKey: e2eOrgModelKey,
    })
    const modelName = uniqueName('Visibility model')
    const {
      items: [model],
    } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
      providerConnectionId: connection.id,
      models: [{ model: fakeOpenAiModelId, name: modelName }],
    })
    expect(model.visibility).toBe('members')
    try {
      await page.goto('/admin/thunderbolt/models')
      await page.getByRole('button', { name: `Open ${modelName}` }).click()
      await page.getByRole('button', { name: 'More' }).click()
      await page.getByRole('menuitem', { name: 'Edit' }).click()
      await page.getByRole('combobox', { name: 'Visibility' }).click()
      await page.getByRole('option', { name: 'Everyone' }).click()
      const saved = page.waitForResponse(
        (response) =>
          pathOf(response.url()) === `/v1/admin/org-models/${model.id}` && response.request().method() === 'PATCH',
      )
      await page.getByRole('button', { name: 'Save' }).click()
      expect(((await (await saved).json()) as OrgModel).visibility).toBe('everyone')
      await expect(page.getByRole('heading', { name: modelName })).toBeVisible()
      await expect(page.getByText('Everyone', { exact: true })).toBeVisible()
    } finally {
      await adminApi.request('DELETE', `admin/org-models/${model.id}`)
      await adminApi.request('DELETE', `admin/org-connections/${connection.id}`)
    }
  })

  test('setting a model as the default moves the badge and falls back while it is off', async ({
    page,
    request,
    adminApi,
    adminSession,
  }) => {
    const row = await findOpus(adminApi)
    expect(row, 'the seeded Opus row').toBeDefined()
    const fallback = defaultModelDeepSeekV41Flash
    const configDefault = async () => {
      const response = await request.get(`${adminApiBaseUrl}/config`, {
        headers: { Authorization: `Bearer ${adminSession.token}` },
      })
      return ((await response.json()) as { defaults: { models: { defaultModelId?: string } } }).defaults.models
        .defaultModelId
    }
    const defaultRow = (name: string) => page.getByRole('button', { name: new RegExp(`^Open ${escapeName(name)}`) })
    try {
      await page.goto('/admin/thunderbolt/models')
      // With nothing picked, the effective default still offers to be picked.
      await defaultRow(fallback.name).click()
      await page.getByRole('button', { name: 'More' }).click()
      await expect(page.getByRole('menuitem', { name: 'Set as default' })).toBeVisible()
      await page.keyboard.press('Escape')
      await defaultRow(opus.name).click()
      await page.getByRole('button', { name: 'More' }).click()
      await page.getByRole('menuitem', { name: 'Set as default' }).click()
      await expect(defaultRow(opus.name).getByText('Default', { exact: true })).toBeVisible()
      await expect(defaultRow(fallback.name).getByText('Default', { exact: true })).toHaveCount(0)
      expect(await configDefault()).toBe(opus.id)

      // Turning the default off names its replacement, and members fall back to it.
      await page.getByRole('switch', { name: `Disable ${opus.name}`, exact: true }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText(`${fallback.name} becomes the default model for members.`)
      await dialog.getByRole('button', { name: 'Turn off' }).click()
      await expect(page.getByRole('switch', { name: `Enable ${opus.name}`, exact: true })).not.toBeChecked()
      expect(await configDefault()).toBe(fallback.id)

      // Turned back on, it is the default again without picking it twice.
      await page.getByRole('switch', { name: `Enable ${opus.name}`, exact: true }).click()
      await expect(page.getByRole('switch', { name: `Disable ${opus.name}`, exact: true })).toBeChecked()
      expect(await configDefault()).toBe(opus.id)
    } finally {
      await adminApi.setPolicy('default_model_id', null)
    }
  })
})
