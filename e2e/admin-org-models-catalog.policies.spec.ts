/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import { defaultModelOpus55, defaultModels } from '../shared/defaults/models'
import { adminApiBaseUrl, adminTest as test, createAdminApiRequest } from './admin/helpers'

/*
 * Switching a built-in model off, end to end. A switch applies to everyone, so it reaches every other
 * spec running at the time. This file runs only in the opt-in `admin-policies` project, in its own
 * invocation, one test at a time, and turns the model back on when it ends.
 */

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

test.describe('built-in model switches', () => {
  test.describe.configure({ mode: 'serial' })

  test.afterAll(async ({ playwright, adminSession }) => {
    const request = await playwright.request.newContext()
    try {
      await createAdminApiRequest(request, adminSession.token).request('PATCH', `admin/catalog-models/${opus.model}`, {
        enabled: true,
      })
    } finally {
      await request.dispose()
    }
  })

  const openPicker = async (member: Page) => {
    await member.goto('/chats/new')
    await member.getByTestId('model-selector-trigger').click()
    await expect(member.getByRole('button', { name: otherOption }).first()).toBeVisible()
  }

  test('turning a built-in model off hides it for members and refuses it, at desktop and at 400 px', async ({
    page,
    request,
    memberPage,
  }) => {
    const member = await memberPage()
    const desktop = member.page.viewportSize() ?? { width: 1280, height: 720 }
    for (const viewport of [null, { width: 400, height: 860 }]) {
      if (viewport) {
        await member.page.setViewportSize(viewport)
      }
      await openPicker(member.page)
      await expect(member.page.getByRole('button', { name: opusOption })).toBeVisible()
      await member.page.keyboard.press('Escape')
    }
    await member.page.setViewportSize(desktop)

    // The admin turns it off on the Models screen.
    await page.goto('/admin/thunderbolt/models')
    await expect(page.getByRole('heading', { name: 'Built-in models' })).toBeVisible()
    const toggle = page.getByRole('switch', { name: opus.name, exact: true })
    await expect(toggle).toBeChecked()
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/v1/admin/catalog-models/${opus.model}` &&
        response.request().method() === 'PATCH',
    )
    await toggle.click()
    expect((await saved).ok()).toBe(true)
    await expect(toggle).not.toBeChecked()

    const refreshed = member.page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/v1/org/resources',
    )
    await member.page.reload()
    await refreshed
    for (const viewport of [null, { width: 400, height: 860 }]) {
      if (viewport) {
        await member.page.setViewportSize(viewport)
      }
      await openPicker(member.page)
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
})
