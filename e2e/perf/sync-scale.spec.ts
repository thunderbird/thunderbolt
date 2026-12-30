/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Sync at scale: a new device and a returning device against an account seeded with a heavy history, measured through
 * an unthrottled metering proxy. Writes `qa-out-performance/sync-scale-<profile>-<chats>.json`.
 *
 * Options (environment): `SYNC_SCALE_PROFILE` (`heavy` | `agent-heavy`, default `agent-heavy`), `SYNC_SCALE_CHATS`
 * (chat count; each profile has a default), `SYNC_SCALE_HISTORY` (partial saves per assistant message, default 1),
 * `SYNC_SCALE_TIMEOUT_MINUTES` (the longest any one wait may take, default 120; the test itself stops 5 minutes later).
 *
 * Anchors. New device: the first token response after the recovery phrase is submitted. Returning device: the page
 * navigation (its sidebar is already local, so a token anchor would read zero). `msToPriority1` and `msToFullSync`
 * share that anchor, so they compare directly. On the new device `msToPriority1` is when the proxy forwards the priority-1
 * checkpoint, not a sidebar: the setup tab shows the settings sidebar until setup is dismissed. The sidebar is still
 * asserted afterwards.
 *
 * Run with: bun run perf:sync-scale
 */

import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type BrowserContext, type CDPSession, type ConsoleMessage, type Page } from '@playwright/test'
import { startSyncProxy, type SyncProxy } from '../sync-proxy'
import { waitForDeviceState, waitForUserId } from '../e2ee/db'
import { expect, test } from '../e2ee/fixtures'
import {
  createE2eeEmail,
  finishAdditionalDeviceSetup,
  getDeviceId,
  loginViaConsumerOtp,
  seedLegacyRecoveryAccount,
  startPhraseRecovery,
  submitRecoveryPhrase,
} from '../e2ee/helpers'
import {
  appendMessages,
  catchUpTimeoutMs,
  bucketToRetainedRatio,
  maxOpId,
  opsSince,
  profileShape,
  seedAccount,
  userOpCount,
  type SeededAccount,
  type SyncScaleProfile,
} from './sync-scale-seed'

const powersyncTarget = `http://${process.env.E2E_SERVICES_HOST ?? 'localhost'}:${process.env.E2E_POWERSYNC_PORT ?? 8081}`
const profile: SyncScaleProfile = process.env.SYNC_SCALE_PROFILE === 'heavy' ? 'heavy' : 'agent-heavy'
const chats = process.env.SYNC_SCALE_CHATS ? Number(process.env.SYNC_SCALE_CHATS) : undefined
const history = process.env.SYNC_SCALE_HISTORY ? Number(process.env.SYNC_SCALE_HISTORY) : 1

type ScenarioMetrics = {
  msToPriority1: number
  msToFullSync: number
  bytesReceived: number
  opsReceived: number
  opfsBytes: number
  peakHeapBytes: number
  msToFirstChatRender: number
  bucketToRetainedRatio: number
}

/** Collects the wall-clock time of the app's `Full sync complete` console lines from a page. */
const watchFullSync = (page: Page) => {
  const waiters: ((at: number) => void)[] = []
  const seen: number[] = []
  page.on('console', (message: ConsoleMessage) => {
    if (!/Full sync complete/.test(message.text())) {
      return
    }
    const at = Date.now()
    seen.push(at)
    waiters.splice(0).forEach((resolve) => resolve(at))
  })
  return {
    next: (): Promise<number> => {
      const [first] = seen
      if (first !== undefined) {
        return Promise.resolve(first)
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No Full sync complete line')), catchUpTimeoutMs)
        waiters.push((at) => {
          clearTimeout(timer)
          resolve(at)
        })
      })
    },
  }
}

/** Polls the page's JS heap once a second through CDP and keeps the highest reading. */
const watchHeap = async (context: BrowserContext, page: Page) => {
  const session: CDPSession = await context.newCDPSession(page)
  await session.send('Performance.enable')
  const state: { peak: number; error?: unknown } = { peak: 0 }
  const sample = async () => {
    const { metrics } = await session.send('Performance.getMetrics')
    state.peak = Math.max(state.peak, metrics.find((metric) => metric.name === 'JSHeapUsedSize')?.value ?? 0)
  }
  const timer = setInterval(() => {
    sample().catch((error) => {
      state.error = error
    })
  }, 1_000)
  return {
    stop: async (): Promise<number> => {
      clearInterval(timer)
      await sample()
      if (state.error) {
        throw state.error
      }
      return state.peak
    },
  }
}

const opfsBytes = (page: Page): Promise<number> =>
  page.evaluate(async () => (await navigator.storage.estimate()).usage ?? Number.NaN)

/** Finds the rendered message carrying `label`, the marker the seeder puts in a chat's last message. */
const lastMessageLocator = (page: Page, label: string) => page.getByText(new RegExp(`\\b${label}\\b`)).first()

/** Click the newest chat and wait for its last message; returns the time from the click. */
const openNewestChat = async (page: Page, account: SeededAccount): Promise<number> => {
  const started = Date.now()
  await page.getByRole('button', { name: account.newestChat.title, exact: true }).click()
  await expect(lastMessageLocator(page, account.newestChat.lastMessage)).toBeVisible({ timeout: catchUpTimeoutMs })
  return Date.now() - started
}

const waitForSidebar = async (page: Page, account: SeededAccount): Promise<void> => {
  await expect(page.getByRole('button', { name: account.topProjectName, exact: true })).toBeVisible({
    timeout: catchUpTimeoutMs,
  })
  await expect(page.getByRole('button', { name: account.newestChat.title, exact: true })).toBeVisible({
    timeout: catchUpTimeoutMs,
  })
}

const runStarted = Date.now()

/** Progress for a run that takes minutes. */
const step = (name: string): void => {
  // eslint-disable-next-line no-console -- Progress of a run that takes minutes.
  console.log(`[sync-scale] +${Math.round((Date.now() - runStarted) / 1000)}s ${name}`)
}

/** A metric that is zero, missing or not a number means the run measured nothing, so it must not reach the budget. */
const assertMeasured = (scenario: string, metrics: ScenarioMetrics): void => {
  const unmeasured = Object.entries(metrics)
    .filter(([, value]) => !(Number.isFinite(value) && value > 0))
    .map(([name]) => name)
  expect(unmeasured, `${scenario} metrics that measured nothing`).toEqual([])
}

/** The short git revision of the runner, or `unknown` outside a git checkout. */
const revision = (): string => {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

/** Keeps every console message and page error of a page, so a failed run can say what the browser saw. */
const collectBrowserLog = (log: string[], page: Page, label: string): void => {
  page.on('console', (message) =>
    log.push(`${new Date().toISOString()} [${label}] ${message.type()} ${message.text()}`),
  )
  page.on('pageerror', (error) => log.push(`${new Date().toISOString()} [${label}] pageerror ${error.stack ?? error}`))
}

test('sync at scale: new device and returning device', async ({ launchOptions }, testInfo) => {
  const shape = profileShape(profile, { chats, history })
  const chatCount = shape.length
  const email = createE2eeEmail()
  // A persistent profile, like a real user's: an incognito context caps OPFS at about 2 GB.
  const userDataDir = mkdtempSync(join(tmpdir(), 'sync-scale-'))
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...launchOptions,
    baseURL: 'http://localhost:1423',
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const page = context.pages()[0] ?? (await context.newPage())
  let proxy: SyncProxy | undefined
  const timing = { armed: false, anchor: 0 }
  const powerSyncUrl = { current: '' }
  const browserLog: string[] = []
  collectBrowserLog(browserLog, page, 'new')

  try {
    await loginViaConsumerOtp(page, email)
    const userId = await waitForUserId(email)
    const legacy = await seedLegacyRecoveryAccount(userId)
    step('account ready, seeding')
    const seedStarted = Date.now()
    const seeded = await seedAccount(userId, legacy.dek0, shape)
    const seedMs = Date.now() - seedStarted
    step(`seeded ${JSON.stringify(seeded.counts)}`)
    test.info().annotations.push({ type: 'seed', description: `${JSON.stringify(seeded.counts)} in ${seedMs}ms` })

    proxy = await startSyncProxy({ target: powersyncTarget })
    powerSyncUrl.current = proxy.url
    await context.route('**/powersync/token', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      if (timing.armed && timing.anchor === 0) {
        timing.anchor = Date.now()
      }
      await route.fulfill({ response, json: { ...body, powerSyncUrl: powerSyncUrl.current } })
    })

    // New device: recover with the phrase, then everything downloads at once.
    const dialog = await startPhraseRecovery(page)
    const fullSync = watchFullSync(page)
    const heap = await watchHeap(context, page)
    timing.armed = true
    await submitRecoveryPhrase(dialog, legacy.phrase)
    await finishAdditionalDeviceSetup(page)
    step('device set up')
    // Setup ends on Settings; the chat list is one click away, with no reload to restart the sync.
    await page.getByRole('button', { name: 'Chats', exact: true }).click()
    await waitForDeviceState(userId, await getDeviceId(page), (state) => state.trusted && state.hasEnvelope)
    await waitForSidebar(page, seeded)
    const newPriority1At = proxy.priorityOneAt()
    expect(newPriority1At, 'the sync stream never completed priority 1').toBeGreaterThan(0)
    step('sidebar visible')
    expect(timing.anchor, 'the recovery never asked for a token through the proxy').toBeGreaterThan(0)
    const newPriority1 = newPriority1At - timing.anchor
    const newFullSync = (await fullSync.next()) - timing.anchor
    step('new device full sync')
    const newChatRender = await openNewestChat(page, seeded)
    step('new device chat rendered')
    const newDevice: ScenarioMetrics = {
      msToPriority1: newPriority1,
      msToFullSync: newFullSync,
      bytesReceived: proxy.bytes(),
      opsReceived: await userOpCount(userId),
      opfsBytes: await opfsBytes(page),
      peakHeapBytes: await heap.stop(),
      msToFirstChatRender: newChatRender,
      bucketToRetainedRatio: await bucketToRetainedRatio(userId),
    }

    // Returning device: the page closes, the account grows by about 1 %, the page reopens on the same storage.
    await page.close()
    const opBefore = await maxOpId(userId)
    const appended = await appendMessages(userId, legacy.dek0, seeded, history)
    step('appended')
    const returningProxy = await startSyncProxy({ target: powersyncTarget })
    powerSyncUrl.current = returningProxy.url
    try {
      const returning = await context.newPage()
      collectBrowserLog(browserLog, returning, 'returning')
      const returningFullSync = watchFullSync(returning)
      const returningHeap = await watchHeap(context, returning)
      const navigated = Date.now()
      await returning.goto('/')
      await waitForSidebar(returning, appended)
      step('returning sidebar visible')
      const returningPriority1 = Date.now() - navigated
      const returningFull = (await returningFullSync.next()) - navigated
      step('returning full sync')
      const returningRender = await openNewestChat(returning, appended)
      const returningDevice: ScenarioMetrics = {
        msToPriority1: returningPriority1,
        msToFullSync: returningFull,
        bytesReceived: returningProxy.bytes(),
        opsReceived: await opsSince(userId, opBefore),
        opfsBytes: await opfsBytes(returning),
        peakHeapBytes: await returningHeap.stop(),
        msToFirstChatRender: returningRender,
        bucketToRetainedRatio: await bucketToRetainedRatio(userId),
      }

      assertMeasured('new', newDevice)
      assertMeasured('returning', returningDevice)

      const report = {
        schemaVersion: 1,
        measurement: 'sync-scale-v1',
        runnerRevision: revision(),
        profile,
        chats: chatCount,
        history,
        seed: { ...seeded.counts, seedMs, appendedOps: appended.appendedOps },
        scenarios: { new: newDevice, returning: returningDevice },
      }
      mkdirSync('qa-out-performance', { recursive: true })
      const file = `qa-out-performance/sync-scale-${profile}-${chatCount}.json`
      writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)
      test.info().annotations.push({ type: 'sync-scale', description: JSON.stringify(report) })
    } finally {
      await returningProxy.close()
    }
  } catch (error) {
    const logFile = testInfo.outputPath('browser-console.txt')
    writeFileSync(logFile, browserLog.join('\n') || 'no browser output')
    await testInfo.attach('browser-console.txt', { path: logFile, contentType: 'text/plain' })
    throw error
  } finally {
    try {
      await proxy?.close()
      await context.close()
    } finally {
      rmSync(userDataDir, { recursive: true, force: true })
    }
  }
})
