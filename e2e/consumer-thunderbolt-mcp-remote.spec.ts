/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { collectPageErrors, loginViaEmailCode } from './helpers'
import { expect, test } from './test'

const nodeId = 'c'.repeat(64)
const storeKey = 'thunderbolt_mcp_remote'

/**
 * The remote Thunderbolt MCP row and panel in their off-by-default state. With the switch off the wasm listener never
 * loads, so no `thunderbolt_acp_client` request (glue or `.wasm`) means no relay traffic is possible.
 */
test.describe('Thunderbolt MCP (remote) settings', () => {
  test('shows the row off, manages approved devices, and never loads the wasm', async ({ page }) => {
    const errors = collectPageErrors(page)
    const wasmRequests: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('thunderbolt_acp_client')) {
        wasmRequests.push(request.url())
      }
    })

    await page.addInitScript(
      ({ key, node }) => {
        if (localStorage.getItem(key)) {
          return
        }
        localStorage.setItem(
          key,
          JSON.stringify({
            state: { enabled: false, secretKeyHex: 'a'.repeat(64), approvedNodes: [node], ticket: null },
            version: 0,
          }),
        )
      },
      { key: storeKey, node: nodeId },
    )

    await loginViaEmailCode(page)
    await page.goto('/settings/agents')
    await expect(page.getByTestId('agent-list')).toBeVisible({ timeout: 10_000 })

    const row = page.getByTestId('agent-row-thunderbolt-mcp-remote')
    await expect(row).toBeVisible()
    await expect(row.getByText('Off', { exact: true })).toBeVisible()
    await expect(row.getByRole('switch', { name: 'Enable remote Thunderbolt MCP access' })).not.toBeChecked()

    await page.getByRole('button', { name: 'Open Thunderbolt MCP (remote)' }).click()
    const panel = page
      .getByRole('complementary')
      .filter({ hasText: 'Thunderbolt MCP (remote)' })
      .or(page.getByRole('dialog', { name: 'Thunderbolt MCP (remote)' }))
    await expect(panel).toBeVisible()
    await expect(panel.getByRole('switch', { name: 'Enable remote Thunderbolt MCP access' })).not.toBeChecked()
    await expect(panel.getByText('Connect', { exact: true })).toHaveCount(0)
    await expect(panel.getByTitle(nodeId)).toBeVisible()

    // Cancelling the reset leaves the panel unchanged.
    await panel.getByRole('button', { name: 'Reset key' }).click()
    const confirm = page.getByRole('alertdialog')
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(confirm).toBeHidden()
    await expect(panel.getByTitle(nodeId)).toBeVisible()
    await expect(panel.getByRole('switch', { name: 'Enable remote Thunderbolt MCP access' })).not.toBeChecked()

    await panel.getByRole('button', { name: `Revoke ${nodeId}` }).click()
    await expect(panel.getByText(/No devices yet/)).toBeVisible()
    await expect(panel.getByTitle(nodeId)).toHaveCount(0)

    expect(wasmRequests).toEqual([])
    expect(errors).toEqual([])
  })
})
