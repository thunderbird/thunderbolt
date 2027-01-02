/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * A device that was offline while another device ran a long agent turn, catching up over a slow link.
 * **Claim: the sidebar (projects, chats) arrives before the message bytes, the empty chat shows download
 * progress, the open chat fills in without a reload, and the turn's streaming saves did not multiply what the
 * sync service stores for it.**
 *
 * Device A goes offline by closing its page (its storage stays, like an app on disk). Device B creates a project
 * and runs the long fixture reply. A reopens with its token response rewritten to point at a metering proxy
 * limited to 4 KB/s. The sync SharedWorker is out of Playwright's reach, so a proxy is the only way to count or
 * slow what it downloads. This spec runs the fake provider itself: the e2ee backend's provider URL targets it.
 *
 * Requires the PowerSync + Postgres harness. Run with:
 *   bash scripts/run-e2ee-powersync.sh sync-catch-up.spec.ts
 */

import type { Server } from 'node:http'
import { defaultModelOpus55 } from '../../shared/defaults/models'
import { createFakeProvider } from '../fake-provider'
import { performanceStreamEnd, performanceStreamPrompt } from '../streaming-fixture'
import { startSyncProxy } from '../sync-proxy'
import { messageWriteBytes, sql, waitForUserId } from './db'
import { expect, test } from './fixtures'
import { completeFirstDeviceSetup, createE2eeEmail, loginViaConsumerOtp, trustAdditionalDevice } from './helpers'

const fakeProviderPort = Number(process.env.FAKE_PROVIDER_PORT ?? 9878)
const powersyncTarget = `http://${process.env.E2E_SERVICES_HOST ?? 'localhost'}:${process.env.E2E_POWERSYNC_PORT ?? 8081}`
const linkBytesPerSecond = 4096
// Saved once per 5 s the reply is a handful of copies (about 2.5x its final size); saved every 500 ms it is about 7x.
const writeAmplificationBudget = 6

let fakeProvider: Server

test.beforeAll(async () => {
  fakeProvider = await createFakeProvider(fakeProviderPort)
})

test.afterAll(async () => {
  await new Promise<void>((resolve) => fakeProvider.close(() => resolve()))
})

test.slow()

test('a device that was offline during a long turn shows the sidebar first and catches up without a reload', async ({
  browser,
  page,
}) => {
  const email = createE2eeEmail()
  await loginViaConsumerOtp(page, email)
  const userId = await waitForUserId(email)
  await completeFirstDeviceSetup(page)
  const contextA = page.context()

  const deviceB = await trustAdditionalDevice(browser, page, { email, userId, profile: 'firefox' })
  const proxy = await startSyncProxy({ target: powersyncTarget, bytesPerSecond: linkBytesPerSecond })
  try {
    // A quits while B works. Its context keeps the database and keys.
    await page.close()

    const pageB = deviceB.page
    await pageB.goto('/')
    const projectName = `Catch-up project ${crypto.randomUUID().slice(0, 8)}`
    await pageB.getByRole('button', { name: 'Project options', exact: true }).click()
    await pageB.getByRole('menuitem', { name: 'New project', exact: true }).click()
    const create = pageB.getByRole('dialog', { name: 'Create project', exact: true })
    await create.getByRole('textbox', { name: 'Name', exact: true }).fill(projectName)
    await create.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(create).toBeHidden()

    // The default model routes to a provider the fake does not stand in for.
    await pageB.getByTestId('model-selector-trigger').click()
    await pageB.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
    await pageB.keyboard.press('Escape')
    await pageB.locator('textarea').fill(performanceStreamPrompt)
    await pageB.getByRole('button', { name: 'Send message' }).click()
    await expect(pageB.getByText(performanceStreamEnd, { exact: true })).toBeVisible({ timeout: 90_000 })

    // The connector uploads in the background, so the row can land after the UI shows the reply.
    const findAssistantId = async () => {
      const [row] = await sql<{ id: string }[]>`
        SELECT m.id
        FROM powersync.chat_messages m
        JOIN powersync.chat_threads t ON t.id = m.chat_thread_id
        JOIN powersync.projects p ON p.id = t.project_id
        WHERE m.user_id = ${userId} AND m.role = 'assistant'
      `
      return row?.id
    }
    await expect
      .poll(findAssistantId, { message: 'B saved the reply in a chat inside the project', timeout: 30_000 })
      .toBeDefined()
    const assistantId = (await findAssistantId())!

    // Wait for the sync service to finish queueing the turn: its bytes hold still across three reads.
    let settled = await messageWriteBytes(userId, assistantId)
    let unchangedReads = 0
    await expect
      .poll(
        async () => {
          const next = await messageWriteBytes(userId, assistantId)
          unchangedReads = next.total === settled.total && next.final > 0 ? unchangedReads + 1 : 0
          settled = next
          return unchangedReads
        },
        { timeout: 60_000, intervals: [2_000] },
      )
      .toBeGreaterThanOrEqual(3)
    const { total, final } = settled

    await contextA.route('**/powersync/token', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      await route.fulfill({ response, json: { ...body, powerSyncUrl: proxy.url } })
    })
    const pageA = await contextA.newPage()
    await pageA.goto('/')

    // The sidebar arrives while the messages are still on the wire.
    await expect(pageA.getByRole('button', { name: projectName, exact: true })).toBeVisible({ timeout: 60_000 })
    const bytesAtProject = proxy.bytes()

    await pageA.getByRole('button', { name: projectName, exact: true }).click()
    await pageA
      .locator('[id^="project-chats-"]')
      .getByRole('button', { name: /^Render the deterministic/ })
      .first()
      .click()
    await expect.soft(pageA.getByText(/Downloading messages… \d+%/)).toBeVisible({ timeout: 60_000 })

    await expect(pageA.getByText(performanceStreamEnd, { exact: true })).toBeVisible({ timeout: 120_000 })

    const bytesAfterProject = proxy.bytes() - bytesAtProject
    test.info().annotations.push({
      type: 'sync-catch-up',
      description:
        `final=${final} total=${total} ratio=${(total / final).toFixed(2)} ` +
        `bytesAtProject=${bytesAtProject} bytesAfterProject=${bytesAfterProject} ` +
        `proxyBytes=${proxy.bytes()}`,
    })
    expect.soft(proxy.bytes(), 'the stream went through the throttle').toBeGreaterThan(final)
    expect.soft(bytesAtProject, 'the project showed up before the message bytes').toBeLessThan(final)
    expect.soft(bytesAfterProject, 'the message bytes came after the project was visible').toBeGreaterThanOrEqual(final)
    expect(total).toBeLessThanOrEqual(writeAmplificationBudget * final)
  } finally {
    await proxy.close()
    await deviceB.context.close()
  }
})
