/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defaultModelOpus55 } from '../shared/defaults/models'
import { collectPageErrors, loginViaOidc, sendChatPrompt } from './helpers'
import { expect, test } from './test'

test.slow()

const mcpUrl = 'http://127.0.0.1:9879/mcp'

test('the model calls an MCP tool through the proxy and displays its result', async ({ page }) => {
  const errors = collectPageErrors(page)
  const toolCalls: string[] = []
  page.on('request', (request) => {
    if (
      request.url().endsWith('/v1/proxy') &&
      request.headers()['x-proxy-target-url'] === mcpUrl &&
      request.postData()?.includes('"tools/call"')
    ) {
      toolCalls.push(request.postData() ?? '')
    }
  })
  await loginViaOidc(page)
  await page.goto('/settings/connections')
  await page.getByRole('button', { name: /^(New Connection|Add connection)$/ }).click()
  await page.getByRole('button', { name: 'MCP server' }).click()
  await page.getByPlaceholder('Server name (used to prefix tools)').fill('Test Echo')
  await page.getByPlaceholder('http://localhost:8000/mcp/').fill(mcpUrl)
  await page.getByRole('button', { name: 'Test connection' }).click()
  await expect(page.getByText('Connection successful!')).toBeVisible({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Add Server' }).click()
  await page.getByRole('button', { name: 'Open Test Echo', exact: true }).click()
  // Like the probe, readiness includes initialization and tool discovery on this fresh connection.
  await expect(page.getByRole('button', { name: /Available Tools/ })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('Connected', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /Available Tools/ }).click()
  await expect(page.getByText('echo', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Chats', exact: true }).click()
  await page.getByRole('button', { name: 'New Chat', exact: true }).click()
  await expect(page.locator('textarea')).toBeVisible()
  await page.getByTestId('model-selector-trigger').click()
  await page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
  await page.keyboard.press('Escape')
  const marker = `blue-heron-${crypto.randomUUID().slice(0, 8)}`
  await sendChatPrompt(page, `Use the Test Echo echo tool with message "${marker}". Quote its result exactly.`)

  await expect.poll(() => toolCalls.length, { timeout: 90_000 }).toBeGreaterThan(0)
  expect(toolCalls.some((body) => body.includes(marker))).toBe(true)
  // The model loads the echo tool with `load_tools` first; if it writes text between the two calls they land
  // in separate cards, and the echo call is in the last one.
  const toolCard = page.locator('.tool-invocation-card').last()
  await expect(toolCard).toBeVisible()
  await toolCard.getByRole('button').first().click()
  await toolCard
    .getByRole('region')
    .getByRole('button', { name: /Test Echo.*echo/i })
    .click()
  // The model is asked to quote the result too, so the reply can repeat the marker outside the output panel.
  await expect(page.getByTestId('object-view-output')).toBeVisible()
  await expect(page.getByTestId('object-view-output')).toContainText(`MCP result: ${marker}`)
  expect(errors).toHaveLength(0)
})
