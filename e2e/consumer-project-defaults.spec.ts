/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defaultModelDeepSeekV41Flash, defaultModelGlm53 } from '../shared/defaults/models'
import { collectPageErrors, loginViaEmailCode } from './helpers'
import { expect, test } from './test'

test.use({ viewport: { width: 1280, height: 900 } })

test('a project opens new chats on its default agent, model and effort', async ({ page }) => {
  const errors = collectPageErrors(page)
  await page.route('https://inference.tinfoil.sh/v1/models', (route) =>
    route.fulfill({
      json: {
        data: [defaultModelDeepSeekV41Flash, defaultModelGlm53].map(({ model }) => ({
          id: model,
          reasoning: true,
          supported_efforts: ['low', 'medium', 'high'],
        })),
      },
    }),
  )
  await loginViaEmailCode(page)

  const name = 'Defaults project'
  await page.getByRole('button', { name: 'Project options', exact: true }).click()
  await page.getByRole('menuitem', { name: 'New project', exact: true }).click()
  const create = page.getByRole('dialog', { name: 'Create project', exact: true })
  await create.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await create.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(create).toBeHidden()

  const row = page.locator('#sidebar-projects').getByRole('button', { name, exact: true })
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Project settings', exact: true })

  await editor.getByTestId('agent-selector-trigger').click()
  await page.getByRole('button', { name: /^Thunderbolt/ }).click()
  await editor.getByTestId('model-selector-trigger').click()
  await page.getByRole('button', { name: new RegExp(`^${defaultModelGlm53.name}`) }).click()
  const slider = editor.getByRole('slider', { name: 'Reasoning effort' })
  await slider.focus()
  await page.keyboard.press('End')
  await expect(slider).toHaveAttribute('aria-valuetext', 'High')
  await editor.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(editor).toBeHidden()

  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New chat', exact: true }).click()
  const composerModel = page.getByTestId('model-selector-trigger')
  await expect(composerModel).toContainText(defaultModelGlm53.name)
  await expect(composerModel).toHaveAttribute('title', 'Reasoning effort: High')

  // In-app navigation keeps the project session in memory; it must not leak into a plain new chat.
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByRole('dialog', { name: 'Search', exact: true }).getByRole('option', { name: 'New chat' }).click()
  await expect(page).toHaveURL(/\/chats\/new$/)
  await expect(composerModel).toContainText(defaultModelDeepSeekV41Flash.name)
  await expect(composerModel).toHaveAttribute('title', 'Reasoning effort: Low')

  expect(errors).toEqual([])
})
