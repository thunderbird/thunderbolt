/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Page } from '@playwright/test'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { fakeProviderReply } from './fake-provider'
import { collectPageErrors, loginViaEmailCode, sendChatPrompt } from './helpers'
import { createdSkill, createSkillPrompt } from './skill-management-fixture'
import { expect, test } from './test'

const chooseFakeModel = async (page: Page) => {
  await page.getByTestId('model-selector-trigger').click()
  await page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
  await page.keyboard.press('Escape')
}

/**
 * The fake provider plays a model that calls `create_skill`. The DAL write, the skill panel over the chat and the
 * Settings list are the real app.
 */
test('a skill the agent creates is saved at once and opens for review, where the user can edit it', async ({
  page,
}) => {
  const errors = collectPageErrors(page)
  await loginViaEmailCode(page)
  await chooseFakeModel(page)

  await sendChatPrompt(page, createSkillPrompt)
  // The saved skill opens read-only, as Settings → Skills shows it.
  const panelTitle = page.getByRole('heading', { name: createdSkill.label })
  await expect(panelTitle).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(createdSkill.instruction, { exact: true })).toBeVisible()
  await expect(page.locator('[data-quotable-message-id]').last()).toContainText(fakeProviderReply)

  // Edit from the ⋯ menu; every field takes edits, the text areas included.
  const panel = page.locator('section', { has: panelTitle })
  await panel.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Edit' }).click()
  const instructions = page.getByLabel('Instructions')
  await instructions.fill(`${createdSkill.instruction} Keep it short.`)
  await expect(instructions).toHaveValue(`${createdSkill.instruction} Keep it short.`)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText(`${createdSkill.instruction} Keep it short.`, { exact: true })).toBeVisible()

  // Below 768px the panel is a full-screen dialog whose close control is named Close.
  const phoneWidth = (page.viewportSize()?.width ?? 1280) < 768
  const surface = phoneWidth ? page.getByRole('dialog') : panel
  await surface.getByRole('button', { name: phoneWidth ? 'Close' : 'Close details', exact: true }).click()
  await expect(panelTitle).toHaveCount(0)

  await page.goto('/settings/skills')
  await expect(page.getByText(createdSkill.label, { exact: true })).toHaveCount(1)

  expect(errors).toEqual([])
})
