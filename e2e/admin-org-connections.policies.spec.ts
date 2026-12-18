/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import { adminTest as test } from './admin/helpers'

/*
 * The deployment Anthropic connection, removed and added back. Removing it takes the built-in Opus
 * model off the org's list for every admin spec running at the time, so this file runs only in the
 * opt-in `admin-policies` project, one test at a time.
 */

const providerKey = 'sk-test-org-provider-e2e-ABCD'

/** The stack is shared, so a spec that removed the connection ends with it added back. */
const addBackAnthropic = async (page: Page) => {
  await page
    .getByRole('button', { name: /^(New Connection|Add connection)$/ })
    .first()
    .click()
  await page.getByRole('button', { name: 'Add back Anthropic' }).click()
  await page.getByLabel('API key').fill(providerKey)
  await page.getByRole('button', { name: 'Add back', exact: true }).click()
  await expect(page.getByText('Key ending in ••••ABCD')).toBeVisible()
}

test('the deployment Anthropic connection can be edited, removed and added back with its models', async ({ page }) => {
  await page.goto('/admin/thunderbolt/connections')
  const row = page.getByRole('button', { name: 'Open Anthropic', exact: true })
  await expect(row).toBeVisible()

  await row.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Remove' })).toBeEnabled()
  await page.keyboard.press('Escape')

  await row.click()
  await page.getByRole('button', { name: 'What is this for?' }).focus()
  await expect(page.getByRole('tooltip')).toContainText(
    'Provided by your deployment. Its environment variable is no longer read.',
  )
  await page.getByRole('button', { name: 'More' }).click()
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Edit' }).click()

  const name = page.getByLabel('Name', { exact: true })
  await expect(name).toHaveValue('Anthropic')
  await expect(name).toBeDisabled()
  await expect(page.getByLabel('API key')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'What is this for?' }).focus()
  await expect(page.getByRole('tooltip')).toContainText(
    'Provided by your deployment. Its environment variable is no longer read.',
  )

  // Removing it names Opus, and the model leaves Models until the connection is added back.
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Remove', exact: true }).click()
  await expect(page.getByText('Opus 5.5 stops working.')).toBeVisible()
  try {
    await page.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(row).toHaveCount(0)

    await page.goto('/admin/thunderbolt/models')
    await expect(page.getByRole('heading', { name: 'Models', level: 1 })).toBeVisible()
    await expect(page.getByText('Opus 5.5', { exact: true })).toHaveCount(0)
  } finally {
    // Whatever failed, a retry and the specs after this one need the connection back.
    await page.goto('/admin/thunderbolt/connections')
    if ((await row.count()) === 0) {
      await addBackAnthropic(page)
    }
  }

  await page.goto('/admin/thunderbolt/models')
  await expect(page.getByText('Opus 5.5', { exact: true }).first()).toBeVisible()
})
