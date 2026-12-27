/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { collectPageErrors, loginViaEmailCode } from './helpers'
import { importBackup } from './import-backup'
import { expect, test } from './test'

const connectionName = 'Work account'
const modelName = 'Disconnected Model'

test('a connection without credentials on this device shows off and its switches open the fix', async ({ page }) => {
  const errors = collectPageErrors(page)
  const email = await loginViaEmailCode(page)
  const connectionId = crypto.randomUUID()
  // Enabled for the account, but this device holds no secret for it.
  await importBackup(page, {
    format: 'thunderbolt-export',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    user: { id: 'disconnected-connection-fixture', email },
    tables: {
      provider_connections: [
        { id: connectionId, provider: 'openai', name: connectionName, authMethod: 'api_key', url: null, enabled: 1 },
      ],
      models: [
        {
          id: crypto.randomUUID(),
          providerConnectionId: connectionId,
          provider: 'openai',
          name: modelName,
          model: 'gpt-disconnected',
          enabled: 1,
          isSystem: 0,
          toolUsage: 1,
        },
      ],
    },
  })

  await page.goto('/settings/connections')
  const connectionSwitch = page.getByRole('switch', { name: `Enable ${connectionName}` })
  await expect(connectionSwitch).toHaveAttribute('aria-checked', 'false')
  await connectionSwitch.click()
  await expect(page.getByLabel('API key', { exact: true })).toBeVisible()

  await page.goto('/settings/models')
  const modelSwitch = page.getByRole('switch', { name: `Enable ${modelName}` })
  await expect(modelSwitch).toHaveAttribute('aria-checked', 'false')
  await modelSwitch.click()
  await expect(page.getByText('Connection unavailable on this device.')).toBeVisible()
  expect(errors).toEqual([])
})
