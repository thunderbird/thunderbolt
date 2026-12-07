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

const confirmationCard = (page: Page) => page.getByRole('dialog', { name: `Create the skill /${createdSkill.name}?` })

const expectSkillInLibrary = async (page: Page, visible: boolean) => {
  await page.goto('/settings/skills')
  await expect(page.getByText(createdSkill.label, { exact: true })).toHaveCount(visible ? 1 : 0)
}

/**
 * The fake provider plays a model that calls `create_skill`. The card, the side-panel form, the approval queue, the DAL write and the
 * Settings list are the real app.
 */
test('denying the confirmation card saves nothing, and approving it adds the skill', async ({ page }) => {
  const errors = collectPageErrors(page)
  await loginViaEmailCode(page)
  await chooseFakeModel(page)

  await sendChatPrompt(page, createSkillPrompt)
  const card = confirmationCard(page)
  await expect(card).toBeVisible({ timeout: 30_000 })
  // The proposal opens in the side panel as the form Settings uses.
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue(createdSkill.label)
  await expect(page.getByLabel('Slug')).toHaveValue(createdSkill.name)
  await expect(page.getByLabel('Instructions')).toHaveValue(createdSkill.instruction)
  await card.getByRole('button', { name: 'Cancel' }).click()
  await expect(card).toHaveCount(0)
  await expect(page.locator('[data-quotable-message-id]').last()).toContainText(fakeProviderReply)
  await expectSkillInLibrary(page, false)

  await page.goto('/')
  await chooseFakeModel(page)
  await sendChatPrompt(page, createSkillPrompt)
  await expect(card).toBeVisible({ timeout: 30_000 })
  // Every field takes edits, the text areas included.
  const instructions = page.getByLabel('Instructions')
  await instructions.fill(`${createdSkill.instruction} Keep it short.`)
  await expect(instructions).toHaveValue(`${createdSkill.instruction} Keep it short.`)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(card).toHaveCount(0)
  await expect(page.locator('[data-quotable-message-id]').last()).toContainText(fakeProviderReply)
  await expectSkillInLibrary(page, true)

  expect(errors).toEqual([])
})
