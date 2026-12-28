/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Browser, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test'
// The v1 seed reuses the app's REAL crypto primitives (single source of truth
// for the hybrid-envelope byte layout + AES-GCM wire format), so a seeded legacy
// account is byte-identical to one a shipped v1 build would have produced. These
// primitives are DOM/IndexedDB-free (WebCrypto + @noble only), so they run in the
// Playwright Node process. Absorption on the migrator (`unwrapLegacyCK`) shares
// the same envelope derivation, which is what makes the round-trip real.
import {
  encrypt,
  exportMlKemPublicKey,
  exportPublicKey,
  generateAK,
  generateDEK,
  importMlKemPublicKey,
  importPublicKey,
  uint8ArrayToBase64,
  wrapAK,
  wrapDEK,
  wrapLegacyCK,
} from '../../src/crypto/primitives'
import { deriveSigningKeyPair, mintCanary, signRecoveryAttestation } from '../../src/crypto/canary'
import {
  deriveRecoveryKeyPairFromSeed,
  encodeRecoverySeed,
  generateRecoverySeed,
  sealRecoveryContinuity,
} from '../../src/crypto/recovery-key'
import { initialKeyId, kdfSaltLength } from '../../shared/e2ee-types'
import { e2eSignInCode } from '../helpers'
import {
  getServerSetting,
  seedV1ChatThread,
  seedV1Envelope,
  seedV1Metadata,
  seedV1Setting,
  seedV1Task,
  seedV2Metadata,
  setRecoveryContinuity,
  trustDevice,
  waitForApprovalSession,
  waitForConsumedChallenge,
  waitForDeviceState,
  waitForStepUpOtp,
  type DeviceKeys,
} from './db'

export type DeviceProfile = 'firefox' | 'safari' | 'windows'

export type DeviceSession = {
  context: BrowserContext
  page: Page
}

const deviceUserAgents: Record<DeviceProfile, string> = {
  firefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:141.0) Gecko/20100101 Firefox/141.0',
  safari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15',
  windows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',
}

/**
 * How each profile's device renders in the devices list — the string
 * `revokeTrustedDevice` matches on. Derived from the user agents above by
 * `getDeviceDisplayName` (src/lib/platform.ts), so the two must stay in step.
 */
export const deviceLabels: Record<DeviceProfile, string> = {
  firefox: 'Firefox on macOS',
  safari: 'Safari on macOS',
  windows: 'Chrome on Windows',
}

export const createE2eeEmail = (): string => `playwright-e2ee-${crypto.randomUUID()}@e2e.test`

export const loginViaConsumerOtp = async (page: Page, email: string): Promise<void> => {
  await page.goto('/')

  const emailInput = page.getByPlaceholder('Email')
  // First app boot has to initialize the local DB before the sign-in surface
  // renders; give it a generous ceiling for a cold CI runner (matches the
  // additional-device login wait below).
  await expect(emailInput).toBeVisible({ timeout: 30_000 })
  await emailInput.fill(email)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByText('Check your email', { exact: true })).toBeVisible({ timeout: 30_000 })

  await page.locator('[data-slot="input-otp"]').fill(e2eSignInCode)
  await expect(page).toHaveURL(/\/chats\//, { timeout: 30_000 })
  const setup = page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
  const dismiss = setup.getByRole('button', { name: 'Close', exact: true })
  // Fresh devices need enrollment; a retained keyring can enable sync immediately.
  await expect
    .poll(async () => {
      if (await dismiss.isVisible()) {
        return true
      }
      return page.evaluate(() => {
        const settings = JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state
        const setup = JSON.parse(sessionStorage.getItem('thunderbolt-sync-setup') ?? 'null')
        return settings.syncEnabled === true && !setup?.state.pending
      })
    })
    .toBe(true)
  if (await dismiss.isVisible()) {
    await dismiss.click()
  }
}

/**
 * Bounded tail of each device's console output, so a failure can report what the
 * page was actually doing. Secondary devices are plain `browser.newContext()`
 * pages, which Playwright does not trace — without this, a device that fails to
 * sync leaves no evidence at all beyond a screenshot.
 *
 * The cap has to span EVERY boot of the device, not just the failing one: the
 * causes worth diagnosing (defaults seeded before first sync, a swallowed
 * pending-CRUD reset at sign-in) happen several page loads earlier than the
 * assertion that trips. A whole spec produces a few hundred lines per device.
 */
const consoleTails = new WeakMap<Page, string[]>()
const consoleTailLimit = 2_000

const recordConsole = (page: Page, profile: DeviceProfile): void => {
  const lines: string[] = []
  consoleTails.set(page, lines)
  // Set E2EE_DEBUG_CONSOLE=1 to stream it live instead of only on failure —
  // the only way to get a baseline from a run that PASSES, which is what you
  // need when a failure reproduces on CI but not locally.
  const stream = process.env.E2EE_DEBUG_CONSOLE === '1'
  page.on('console', (message) => {
    const line = `${message.type()}: ${message.text()}`
    if (stream) {
      console.log(`[${profile}] ${line}`)
    }
    lines.push(line)
    if (lines.length > consoleTailLimit) {
      lines.shift()
    }
  })
}

export const createIsolatedDevice = async (browser: Browser, profile: DeviceProfile): Promise<DeviceSession> => {
  const context = await browser.newContext({
    baseURL: 'http://localhost:1423',
    permissions: ['clipboard-read', 'clipboard-write'],
    userAgent: deviceUserAgents[profile],
  })
  const page = await context.newPage()
  recordConsole(page, profile)
  return { context, page }
}

export const getDeviceId = async (page: Page): Promise<string> => {
  const deviceId = await page.evaluate(() => localStorage.getItem('thunderbolt_device_id'))
  if (!deviceId) {
    throw new Error('Browser device ID was not initialized')
  }
  return deviceId
}

/** Backend origin the frontend bundle points at (VITE_THUNDERBOLT_CLOUD_URL). */
export const backendBaseUrl = 'http://localhost:8004/v1'

export type EncryptionApiResponse = { status: number; body: unknown }

/**
 * Replay a page's retained bearer token against the backend with an
 * attacker-chosen `X-Device-ID`. Runs the fetch inside the page so it carries
 * exactly the credential that context still holds — the A4 primitive for probing
 * whether a revoked device's cached token is actually refused, and whether the
 * caller-asserted device id buys anything. Omit `deviceId` to send no header.
 */
export const encryptionApiRequest = async (
  page: Page,
  path: string,
  options: { method?: string; deviceId?: string; body?: unknown } = {},
): Promise<EncryptionApiResponse> =>
  page.evaluate(
    async ({ url, method, deviceId, body }) => {
      const headers: Record<string, string> = {}
      const storedToken = localStorage.getItem('thunderbolt_auth_token')
      const token = storedToken?.startsWith('{') ? (JSON.parse(storedToken) as { token: string }).token : storedToken
      if (token) {
        headers['Authorization'] = `Bearer ${token}`
      }
      if (deviceId) {
        headers['X-Device-ID'] = deviceId
      }
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json'
      }
      const response = await fetch(url, {
        method: method ?? 'GET',
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const parsed = await response.json().catch(() => null)
      return { status: response.status, body: parsed }
    },
    { url: `${backendBaseUrl}${path}`, method: options.method, deviceId: options.deviceId, body: options.body },
  )

/**
 * Turn on sync as the account's first device and return the recovery phrase.
 * With passkeys enabled the wizard then offers one: pass the button to press.
 */
export const completeFirstDeviceSetup = async (
  page: Page,
  passkeyOffer?: 'Create passkey' | 'Not now',
): Promise<string> => {
  await page.goto('/settings/preferences')
  const syncSwitch = page.getByRole('switch', { name: 'Sync This Device With Cloud' })
  await expect(syncSwitch).toBeVisible()
  await syncSwitch.click()

  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('Set up sync', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Continue' }).click()

  const recoveryPhrase = await readRecoveryPhrase(dialog)

  await dialog.getByRole('checkbox').click()
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click()
  if (passkeyOffer) {
    await expect(dialog.getByText('Unlock sync with a passkey')).toBeVisible()
    await dialog.getByRole('button', { name: passkeyOffer }).click()
  }
  await expect(dialog.getByRole('heading', { name: 'Sync is on' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(dialog).toBeHidden({ timeout: 30_000 })
  await expect(syncSwitch).toBeChecked()
  return recoveryPhrase
}

export const startAdditionalDeviceSetup = async (page: Page): Promise<Locator> => {
  await page.goto('/settings/preferences')
  const syncSwitch = page.getByRole('switch', { name: 'Sync This Device With Cloud' })
  await expect(syncSwitch).toBeVisible()
  // The setup dismissed at sign-in can leave its approval session on the server. Wait until this one replaces it.
  const sessionStarted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/v1/devices/me/approval-session',
  )
  await syncSwitch.click()

  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('Approve this device', { exact: true })).toBeVisible({ timeout: 30_000 })
  await sessionStarted
  return dialog
}

export const finishAdditionalDeviceSetup = async (page: Page): Promise<void> => {
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('Sync is on', { exact: true })).toBeVisible({ timeout: 30_000 })
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('switch', { name: 'Sync This Device With Cloud' })).toBeChecked()
}

export const readRecoveryPhrase = async (dialog: Locator): Promise<string> => {
  const recoveryRegion = dialog.getByRole('region', { name: 'Recovery phrase' })
  await expect(recoveryRegion).toBeVisible({ timeout: 30_000 })
  const recoveryPhrase = (await recoveryRegion.innerText()).trim()
  expect(recoveryPhrase.split(/\s+/)).toHaveLength(24)
  return recoveryPhrase
}

/**
 * Whichever dialog is currently showing a recovery phrase — the setup wizard's
 * own step or the global migration dialog. Identified by the phrase region
 * rather than by title, so it resolves to exactly one node even while a yielding
 * wizard is still animating out alongside the migration dialog.
 */
export const recoveryPhraseDialog = (page: Page): Locator =>
  page.getByRole('dialog').filter({ has: page.getByRole('region', { name: 'Recovery phrase' }) })

/**
 * Read the phrase, confirm it was saved, and dismiss.
 *
 * Confirming is not cosmetic: it clears the pending flag that every mint sets.
 * Skip it and the account is left owing a phrase, so `UnsavedRecoveryPhrasePrompt`
 * blocks the whole UI on the next boot — correctly, which is why a test that
 * mints a phrase has to acknowledge it like a user would.
 */
export const acknowledgeRecoveryPhrase = async (dialog: Locator): Promise<string> => {
  const recoveryPhrase = await readRecoveryPhrase(dialog)
  await dialog.getByRole('checkbox').click()
  const continueButton = dialog.getByRole('button', { name: 'Continue', exact: true })
  if (await continueButton.isVisible()) {
    await continueButton.click()
    // The phrase-based locator stops matching once the wizard reaches its confirmation.
    const wizard = dialog.page().getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
    await expect(wizard.getByRole('heading', { name: 'Sync is on' })).toBeVisible()
    await wizard.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(wizard).toBeHidden()
  } else {
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  return recoveryPhrase
}

/**
 * Revoke a trusted device from the devices settings page.
 *
 * Revocation still rotates the Account Key — that is the only step that
 * cryptographically locks the revoked device out — but the recovery phrase is a
 * virtual device now, so the rotation re-anchors the EXISTING recovery slot
 * instead of minting a new phrase. The flow is therefore silent, and the confirm
 * copy must not promise a new phrase; `expectNoRecoveryPhraseShown` checks the
 * other half once the rotation has landed server-side.
 */
export const revokeTrustedDevice = async (page: Page, deviceLabel: string): Promise<void> => {
  await page.goto('/settings/devices')
  await page.getByRole('button', { name: `Revoke ${deviceLabel}` }).click()
  const revokeDialog = page.getByRole('alertdialog')
  await expect(revokeDialog.getByText('Revoke this device?')).toBeVisible()
  await expect(revokeDialog.getByText(/new recovery phrase/i)).toBeHidden()
  await revokeDialog.getByRole('button', { name: 'Revoke' }).click()
  await expect(revokeDialog).toBeHidden({ timeout: 30_000 })
}

/**
 * Assert nothing on screen is offering the user a phrase to write down.
 *
 * Only meaningful AFTER the rotation is observable server-side: the phrase
 * dialog would open from the mutation's success callback, so asserting earlier
 * would pass vacuously against a dialog that has simply not rendered yet.
 */
export const expectNoRecoveryPhraseShown = async (page: Page): Promise<void> => {
  await expect(recoveryPhraseDialog(page)).toBeHidden()
  await expect(page.getByRole('dialog').filter({ hasText: 'Save your new recovery phrase' })).toBeHidden()
}

export const enableTasks = async (page: Page): Promise<void> => {
  await page.goto('/settings/preferences')
  const tasksSwitch = page.getByRole('switch', { name: 'Tasks' })
  await expect(tasksSwitch).toBeVisible()
  if (!(await tasksSwitch.isChecked())) {
    await tasksSwitch.click()
    const telemetryDialog = page.getByRole('alertdialog', { name: 'Telemetry Required' })
    if (await telemetryDialog.isVisible().catch(() => false)) {
      await telemetryDialog.getByRole('button', { name: 'Enable Telemetry' }).click()
      await expect(telemetryDialog).toBeHidden()
    }
  }
  await expect(tasksSwitch)
    .toBeChecked({ timeout: 3_000 })
    .catch(async () => {
      await tasksSwitch.click()
    })
  await expect(tasksSwitch).toBeChecked()
}

export const waitForTasksPreference = async (page: Page, userId: string): Promise<void> => {
  await page.goto('/settings/preferences')
  // The Tasks preference is an encrypted setting that must sync down to this
  // device and decrypt before the switch reflects checked — allow generous
  // headroom for PowerSync propagation on a loaded CI runner.
  try {
    await expect(page.getByRole('switch', { name: 'Tasks' })).toBeChecked({ timeout: 120_000 })
  } catch (error) {
    throw new Error(await describeTasksPreferenceFailure(page, userId), { cause: error })
  }
}

/**
 * Explain WHY the Tasks switch never flipped. The states look identical in the
 * UI but have completely different causes:
 *
 *  - server value decrypts to `false` → something overwrote the account's
 *    setting. Read it off the ciphertext length: base64 ct of 28 chars is 21
 *    bytes, minus the 16-byte GCM tag, so a 5-byte plaintext (`false`); `true`
 *    is 4 bytes and encodes to 27 (or 28 WITH an `=`).
 *  - server value encrypted but this device holds no `thunderbolt_dek_*` → the
 *    keyring never landed, so the codec stored ciphertext as the value;
 *  - server value encrypted and the keyring is complete → a download/decode
 *    problem, and the console should show the codec or key-request failing.
 *
 * The console is dumped in FULL rather than tailed: the interesting lines
 * ("Uploading N operations to backend" as a joining device flushes bundle
 * defaults over the account, or "Failed to clear pending CRUD after sign-in"
 * when the reset that normally hides that is skipped) come from boots well
 * before the failing one.
 */
const describeTasksPreferenceFailure = async (page: Page, userId: string): Promise<string> => {
  const [serverValue, keyNames] = await Promise.all([
    getServerSetting(userId, 'experimental_feature_tasks').catch((err: unknown) => `<unreadable: ${String(err)}>`),
    getEncryptionKeyNames(page).catch((err: unknown) => [`<unreadable: ${String(err)}>`]),
  ])
  const tail = consoleTails.get(page) ?? []
  return [
    'Tasks preference never synced/decrypted on this device.',
    `  server experimental_feature_tasks: ${serverValue ?? '<row missing>'}`,
    `  device IndexedDB keys: ${keyNames.join(', ') || '<none>'}`,
    `  device console (${tail.length} lines${tail.length >= consoleTailLimit ? ', TRUNCATED at the cap' : ''}):`,
    ...tail.map((line) => `    ${line}`),
  ].join('\n')
}

export const getEncryptionKeyNames = async (page: Page): Promise<string[]> =>
  page.evaluate(async () => {
    const databases = await indexedDB.databases()
    if (!databases.some((database) => database.name === 'thunderbolt-keys')) {
      return []
    }
    const request = indexedDB.open('thunderbolt-keys')
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const transaction = database.transaction('keys', 'readonly')
    const keysRequest = transaction.objectStore('keys').getAllKeys()
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      keysRequest.onsuccess = () => resolve(keysRequest.result)
      keysRequest.onerror = () => reject(keysRequest.error)
    })
    database.close()
    return keys.map(String).sort()
  })

/**
 * Count the sync-token requests the page makes from now on. A device that cannot decrypt its account
 * must make none: the sync connection is what uploads queued writes and downloads rows, so a token
 * request is the earliest sign a keyless device is about to sync. Assert the counter sees a keyed
 * device's request too, or a count of zero proves nothing.
 */
export const trackSyncTokenRequests = (page: Page): { count: () => number } => {
  let count = 0
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/powersync/token')) {
      count += 1
    }
  })
  return { count: () => count }
}

/**
 * Follow the sync uploads the page makes from now on. `answered` waits for the server's reply to the one that carries
 * `rowId`. When a test leaves the page before that reply, the app sends the row again with a new ciphertext, which
 * replaces whatever the test wrote to it on the server.
 */
export const trackUploads = (page: Page): { answered: (rowId: string) => Promise<void> } => {
  const bodies: string[] = []
  page.on('requestfinished', (request) => {
    if (request.url().endsWith('/powersync/upload')) {
      bodies.push(request.postData() ?? '')
    }
  })
  return { answered: (rowId) => expect.poll(() => bodies.some((body) => body.includes(rowId))).toBe(true) }
}

export const createTask = async (page: Page, taskText: string): Promise<void> => {
  await page.goto('/tasks')
  await expect(page.getByRole('button', { name: 'New Task' })).toBeVisible()
  await page.getByRole('button', { name: 'New Task' }).click()
  const taskInput = page.getByPlaceholder('Add a new task…')
  await taskInput.fill(taskText)
  await taskInput.press('Enter')
  await expect(page.getByText(taskText, { exact: true })).toBeVisible()
}

/**
 * Edit an existing task's text in place: click its text (which becomes an input),
 * replace the value, and save with Enter. Gives a cell a second valid ciphertext
 * so a rollback attack has an older version to replay.
 */
export const editTask = async (page: Page, currentText: string, newText: string): Promise<void> => {
  await page.getByRole('button', { name: currentText, exact: true }).click()
  const input = page.locator('input:focus')
  await input.fill(newText)
  await input.press('Enter')
  await expect(page.getByText(newText, { exact: true })).toBeVisible()
}

export const signOutKeepingData = async (page: Page): Promise<void> => {
  await page.getByRole('button', { name: 'Account menu' }).click()
  await page.getByRole('button', { name: 'Log out' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Log out' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByPlaceholder('Email')).toBeVisible({ timeout: 30_000 })
}

// =============================================================================
// v1 account seeding (data-preserving v1→v2 migration test)
// =============================================================================

/** v1 canary plaintext prefix — the absorbed CK decrypts it with NO AAD (D1 possession proof). */
const canaryPrefixV1 = 'thunderbolt-canary-v1'

const sha256Hex = async (input: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Match v1 `generateCanarySecret`: 32 random bytes rendered lowercase hex (64 chars). */
const generateCanarySecret = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')

/** A single legacy content key + the operations needed to seed a v1 account around it. */
export type V1SeedCrypto = {
  /** AES-GCM(plaintext, CK) with NO AAD → `__enc:<iv>:<ct>` (v1 wire format). */
  encryptV1: (plaintext: string) => Promise<string>
  /** Hybrid-wrap the CK for one device's transport public keys (the legacy envelope payload). */
  wrapForDevice: (keys: DeviceKeys) => Promise<string>
  /** Build the CK-encrypted, no-AAD canary, its secret and the secret's SHA-256 possession hash. */
  makeCanary: () => Promise<{ canaryIv: string; canaryCtext: string; canarySecret: string; canarySecretHash: string }>
  /** Base64 raw key bytes, for seeding this CK into a device's IndexedDB (THU-877). */
  exportRaw: () => Promise<string>
}

/**
 * Create a fresh legacy content key (extractable AES-256-GCM) and the helpers to
 * build every v1 artifact from it. Extractable so `wrapForDevice` can AES-KW it
 * into the hybrid envelope — byte-identical to the v1/v2 envelope layout, which
 * is exactly what the migrator's `unwrapLegacyCK` expects.
 */
export const createV1SeedCrypto = async (): Promise<V1SeedCrypto> => {
  const ck = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])

  const encryptV1 = async (plaintext: string): Promise<string> => {
    const { iv, ciphertext } = await encrypt(plaintext, ck)
    return `__enc:${iv}:${ciphertext}`
  }

  const wrapForDevice = async (keys: DeviceKeys): Promise<string> => {
    const ecdhPublicKey = await importPublicKey(keys.publicKey)
    const mlkemPublicKey = importMlKemPublicKey(keys.mlkemPublicKey)
    return wrapLegacyCK(ck, ecdhPublicKey, mlkemPublicKey)
  }

  const makeCanary = async () => {
    const canarySecret = generateCanarySecret()
    const { iv, ciphertext } = await encrypt(`${canaryPrefixV1}:${canarySecret}`, ck)
    return { canaryIv: iv, canaryCtext: ciphertext, canarySecret, canarySecretHash: await sha256Hex(canarySecret) }
  }

  const exportRaw = async (): Promise<string> => {
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', ck))
    return Buffer.from(raw).toString('base64')
  }

  return { encryptV1, wrapForDevice, makeCanary, exportRaw }
}

/**
 * Put a legacy v1 content key into this device's IndexedDB under
 * `thunderbolt_ck`, where a formerly-v1 device already has it (the v1->v2 db bump
 * is non-destructive, so it survives).
 *
 * NOT an attacker capability — it models the ordinary state of every real user
 * about to migrate, and it is the anchor THU-877's check actually relies on. A
 * seeded-server spec cannot otherwise reproduce it: it registers a brand-new
 * device, and sync is off until the wizard turns it on, so no legacy row is local
 * at migration time either. Imported NON-EXTRACTABLE, exactly as v1 stored it.
 */
export const seedLocalLegacyCK = async (page: Page, rawKeyBase64: string): Promise<void> => {
  await page.evaluate(async (raw) => {
    const bytes = Uint8Array.from(atob(raw), (character) => character.charCodeAt(0))
    const ck = await crypto.subtle.importKey('raw', bytes as BufferSource, { name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])
    const request = indexedDB.open('thunderbolt-keys', 2)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('keys')) {
        request.result.createObjectStore('keys')
      }
    }
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction('keys', 'readwrite')
      tx.objectStore('keys').put(ck, 'thunderbolt_ck')
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    database.close()
  }, rawKeyBase64)
}

export type SeededV1Data = {
  taskId: string
  taskText: string
  settingKey: string
  settingValue: string
  threadId: string
  threadTitle: string
  /** The account's v1 recovery phrase: BIP-39 of the raw CK, as v1 showed it. */
  v1RecoveryPhrase: string
  /** The v1 canary secret — what v1 clients sent in plain as their possession proof. */
  canarySecret: string
}

/**
 * Seed a complete, decryptable legacy v1 account server-side: a scheme-1 canary,
 * a hybrid envelope per trusted device (wrapping the SAME CK), the devices marked
 * trusted, and real v1-encrypted rows across representative tables (tasks,
 * settings, chat_threads). The returned plaintexts are asserted to reappear
 * after migration — proving zero data loss through the dual-read `"v1"` slot.
 */
export const seedV1Account = async (userId: string, deviceKeys: DeviceKeys[]): Promise<SeededV1Data> => {
  const seedCrypto = await createV1SeedCrypto()

  const canary = await seedCrypto.makeCanary()
  await seedV1Metadata(userId, canary)

  for (const keys of deviceKeys) {
    await seedV1Envelope(userId, keys.deviceId, await seedCrypto.wrapForDevice(keys))
    await trustDevice(keys.deviceId)
  }

  const data: SeededV1Data = {
    taskId: crypto.randomUUID(),
    taskText: `Legacy v1 task ${crypto.randomUUID()}`,
    settingKey: `legacy_pref_${crypto.randomUUID().slice(0, 8)}`,
    settingValue: `legacy-value-${crypto.randomUUID()}`,
    threadId: crypto.randomUUID(),
    threadTitle: `Legacy v1 thread ${crypto.randomUUID()}`,
    v1RecoveryPhrase: encodeRecoverySeed(Buffer.from(await seedCrypto.exportRaw(), 'base64')),
    canarySecret: canary.canarySecret,
  }

  await seedV1Task(userId, data.taskId, await seedCrypto.encryptV1(data.taskText))
  await seedV1Setting(userId, data.settingKey, await seedCrypto.encryptV1(data.settingValue))
  await seedV1ChatThread(userId, data.threadId, await seedCrypto.encryptV1(data.threadTitle))

  return data
}

// =============================================================================
// Migration wizard drivers
// =============================================================================

/**
 * Turn sync on for a device that already holds the keyring, so no wizard opens
 * (`needsSyncSetupWizard` is false once an AK and at least one DEK are staged).
 *
 * Needed after a HEADLESS migration: `runEncryptionInit` provisions keys, but it
 * deliberately does not opt the device into syncing — that stays the user's
 * choice, expressed through this toggle.
 */
export const enableSyncWithoutWizard = async (page: Page): Promise<void> => {
  await page.goto('/settings/preferences')
  const syncSwitch = page.getByRole('switch', { name: 'Sync This Device With Cloud' })
  await expect(syncSwitch).toBeVisible()
  if (await syncSwitch.isChecked()) {
    return
  }
  await syncSwitch.click()
  await expect(syncSwitch).toBeChecked()
}

/**
 * Drive the sync-setup wizard just far enough to REGISTER this device (generate
 * its transport key pair in IndexedDB and POST its public keys), then dismiss it
 * WITHOUT setting up v2 encryption. Leaves the account at scheme "none" so the
 * subsequent v1 seed + `runSeamlessMigration` exercises the real upgrade path.
 */
export const registerDeviceOnly = async (page: Page): Promise<void> => {
  await page.goto('/settings/preferences')
  const syncSwitch = page.getByRole('switch', { name: 'Sync This Device With Cloud' })
  await expect(syncSwitch).toBeVisible()
  await syncSwitch.click()

  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('Set up sync', { exact: true })).toBeVisible()
  // Registration and bootstrap now share one user action. Stop at the metadata request
  // (after registration, before key generation) to seed the pre-upgrade fixture.
  const canaryRoute = '**/v1/encryption/canary'
  // Removed by handler: a bare unroute would also drop a caller's own canary route.
  const failCanary = (route: Route) => route.fulfill({ status: 503, json: { error: 'Registration-only fixture' } })
  await page.route(canaryRoute, failCanary)
  try {
    await dialog.getByRole('button', { name: 'Continue', exact: true }).click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(syncSwitch).not.toBeChecked()
  } finally {
    await page.unroute(canaryRoute, failCanary)
  }
}

/**
 * Drive the seamless v1→v2 migration and return the freshly minted 24-word
 * phrase. Sync is enabled on completion so legacy rows sync down.
 *
 * TWO surfaces can legitimately show the phrase, because two code paths race to
 * call `ensureV2Encryption`:
 *
 *  - the sync-setup wizard, when the user's Continue lands first, and
 *  - the global migration dialog, when `runEncryptionInit`'s headless check
 *    (fire-and-forget at every boot) gets there first — at which point the
 *    wizard yields and completes itself, or never opens at all.
 *
 * Init usually wins, and on a warm harness it can win OUTRIGHT: its phrase
 * modal is already up before the settings page is interactable, which renders
 * the page behind it inert — the sync switch is out of the accessibility tree,
 * so waiting on the switch alone deadlocks. The helper therefore anchors on
 * whichever surface renders first, treats the whole wizard interaction as
 * best-effort, and reads the phrase from whichever dialog ends up holding it.
 * When init won outright the switch was never clicked and headless init
 * deliberately does not opt the device into syncing, so sync is enabled
 * afterwards (no wizard opens then — the keyring is already staged, same as
 * `enableSyncWithoutWizard`). Every order is the same product behaviour — one
 * phrase, shown once, sync on — and the spec asserts the "migrated, not reset"
 * invariant against the server keyring rather than the UI.
 */
export const runSeamlessMigration = async (page: Page): Promise<string> => {
  await page.goto('/settings/preferences')
  const syncSwitch = page.getByRole('switch', { name: 'Sync This Device With Cloud' })
  const phraseDialog = recoveryPhraseDialog(page)

  await expect(syncSwitch.or(phraseDialog).first()).toBeVisible()

  if (!(await phraseDialog.isVisible())) {
    // The switch rendered first — open the wizard. Both steps are best-effort:
    // init can finish (tearing the wizard down and opening the phrase dialog
    // over it) at any point between them.
    await syncSwitch.click({ timeout: 15_000 }).catch(() => {})
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Continue' })
      .click({ timeout: 15_000 })
      .catch(() => {})
  }

  await expect(phraseDialog).toBeVisible({ timeout: 30_000 })
  const recoveryPhrase = await acknowledgeRecoveryPhrase(phraseDialog)

  // Init-won-outright path: the switch was never clicked, so sync is still off.
  await expect(syncSwitch).toBeVisible()
  if (!(await syncSwitch.isChecked())) {
    await syncSwitch.click()
  }
  await expect(syncSwitch).toBeChecked()
  return recoveryPhrase
}

/**
 * Complete the step-up code dialog (THU-875) by reading the emailed code where
 * the inbox would be — the verification table. Simulates a user with inbox
 * access; an attacker without it stalls exactly here.
 *
 * Filling the code auto-submits: the dialog's `InputOTP` fires `onComplete` at
 * full length, which is the same submit the "Generate new phrase" button calls.
 * So the button relabels to "Generating…" the instant the rotation starts — an
 * explicit click on it would never resolve. Fill and let `onComplete` drive it,
 * exactly like the sign-in code entry in `loginViaConsumerOtp`.
 */
export const completeStepUpCode = async (
  page: Page,
  email: string,
  action?: Parameters<typeof waitForStepUpOtp>[1],
): Promise<void> => {
  const codeDialog = page.getByRole('alertdialog')
  await expect(codeDialog.getByText('Enter your verification code')).toBeVisible({ timeout: 15_000 })
  const otp = await waitForStepUpOtp(email, action)
  await codeDialog.locator('[data-slot="input-otp"]').fill(otp)
}

// =============================================================================
// Adversary contexts
// =============================================================================

/**
 * Open the approval on an already-trusted device: the notification's Approve, which starts the
 * code attempt right away. Waits for the pending device's approval session first, so the trusted
 * side never races its creation. Returns the approval dialog.
 */
export const openPendingApproval = async (adminPage: Page, pendingPage: Page): Promise<Locator> => {
  await waitForApprovalSession(await getDeviceId(pendingPage))
  const notification = adminPage.getByRole('dialog').filter({ hasText: 'New device waiting' })
  await expect(notification).toBeVisible({ timeout: 30_000 })
  await notification.getByRole('button', { name: 'Approve' }).click()
  const confirmation = adminPage.getByRole('alertdialog')
  await expect(confirmation.getByText('Which code is on the new device?')).toBeVisible()
  return confirmation
}

/**
 * Approve the pending-device prompt on an already-trusted device the normal way: open it, read
 * the code the pending device shows, tap the same code among the six. Extracted so attack specs
 * can reach full trust without restating the sequence.
 */
export const approvePendingDevice = async (adminPage: Page, pendingPage: Page): Promise<void> => {
  const confirmation = await openPendingApproval(adminPage, pendingPage)
  const code = pendingPage.getByLabel('Approval code', { exact: true })
  await expect(code).toHaveText(/^\d{2}$/, { timeout: 30_000 })
  const options = confirmation.getByRole('group', { name: 'Codes to choose from' })
  await options.getByRole('button', { name: (await code.textContent())!, exact: true }).click()
}

/** The fallback path: type the pending device's 64-hex fingerprint instead of picking a code. */
export const approvePendingDeviceWithFingerprint = async (adminPage: Page, pendingPage: Page): Promise<void> => {
  await pendingPage.getByRole('button', { name: 'Use fingerprint instead' }).click()
  const fingerprint = pendingPage.getByLabel('Device fingerprint', { exact: true })
  await expect(fingerprint).toHaveText(/^(?:[A-F0-9]{4}-){15}[A-F0-9]{4}$/)
  const confirmation = await openPendingApproval(adminPage, pendingPage)
  await confirmation.getByRole('button', { name: 'Use fingerprint instead' }).click()
  await expect(confirmation.getByText('Approve this device?')).toBeVisible()
  await confirmation.getByLabel('Device fingerprint', { exact: true }).fill((await fingerprint.textContent())!)
  await confirmation.getByRole('button', { name: 'Approve' }).click()
}

export type TrustedDevice = DeviceSession & {
  deviceId: string
  label: string
}

export type AdditionalDeviceOptions = {
  email: string
  userId: string
  profile: DeviceProfile
}

/**
 * Bring a second device all the way to trust: register, wait for pending,
 * approve from `adminPage`, then finish setup. Returns the still-open session,
 * so a caller can keep acting as that device afterwards.
 */
export const trustAdditionalDevice = async (
  browser: Browser,
  adminPage: Page,
  { email, userId, profile }: AdditionalDeviceOptions,
): Promise<TrustedDevice> => {
  const device = await createIsolatedDevice(browser, profile)
  await loginViaConsumerOtp(device.page, email)
  await startAdditionalDeviceSetup(device.page)
  const deviceId = await getDeviceId(device.page)
  await waitForDeviceState(userId, deviceId, (state) => state.approvalPending && !state.trusted)

  await approvePendingDevice(adminPage, device.page)
  await waitForConsumedChallenge(userId, 'approve')
  await waitForDeviceState(userId, deviceId, (state) => state.trusted && state.hasEnvelope)
  await finishAdditionalDeviceSetup(device.page)

  return { ...device, deviceId, label: deviceLabels[profile] }
}

/**
 * A4 — a device that held full trust and was then revoked, held offline so it
 * keeps whatever key material and token it cached.
 *
 * That retention is the point: revocation deletes the server envelope and
 * rotates AK and DEK, but it cannot reach a device that never hears about it.
 * What the device can still *do* with what it kept is claim C5.
 */
export const revokedDeviceContext = async (
  browser: Browser,
  adminPage: Page,
  options: AdditionalDeviceOptions,
): Promise<TrustedDevice> => {
  const device = await trustAdditionalDevice(browser, adminPage, options)
  // A revoked device that hears about it wipes itself; an attacker keeps it offline.
  await device.context.setOffline(true)
  await revokeTrustedDevice(adminPage, device.label)
  await waitForConsumedChallenge(options.userId, 'revoke')
  await waitForDeviceState(options.userId, device.deviceId, (state) => state.revokedAt !== null)
  return device
}

/**
 * A5 — a valid authenticated session holding no key material: signed in, never
 * set up for sync, so no AK, no DEK, no device envelope. Models a stolen token
 * rather than a stolen device.
 */
export const stolenSessionContext = async (
  browser: Browser,
  email: string,
  profile: DeviceProfile = 'safari',
): Promise<DeviceSession> => {
  const device = await createIsolatedDevice(browser, profile)
  await loginViaConsumerOtp(device.page, email)
  return device
}

/**
 * A2/A8 — answer `GET /v1/encryption/org-key` with a key the attacker controls.
 *
 * The backend route was deleted with THU-866 and no client requests this path any
 * more, so this interception is a TRIPWIRE rather than a live attack: Playwright
 * fulfills in the browser, so if a client ever re-acquires that fetch the lie lands
 * and `attacks/org-key-substitution.spec.ts` fails.
 *
 * The client fetches the escrow public key from the very server the design
 * distrusts, so this is the whole of claim C11: if nothing pins or verifies that
 * key out of band, every AK this context writes is wrapped to the attacker.
 * Routed on the context so it covers every page in it.
 */
export const serveEvilOrgKey = async (
  context: BrowserContext,
  key: { publicKey: string; fingerprint: string },
): Promise<void> => {
  await context.route('**/v1/encryption/org-key', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ enabled: true, publicKey: key.publicKey, fingerprint: key.fingerprint }),
    })
  })
}

// `changeRecoveryPhraseViaUi` lived here and was deleted: it had no callers and
// had gone stale — it clicked a confirm button labelled 'Generate new phrase',
// which THU-875 replaced with 'Send code' plus the step-up dialog, so it would
// have failed on first use. The working sequence (confirm → `completeStepUpCode`
// → read the phrase region) is driven inline by `rotation.spec.ts` and
// `attacks/silent-recovery-takeover.spec.ts`; extract it from one of those if a
// shared helper is wanted again, rather than from this comment.

/**
 * A2 — serve a chosen AK envelope for `GET /devices/me/envelope`. The hybrid
 * envelope is anonymous (wrapped from the device's PUBLIC keys the server
 * stores), so a malicious server can mint one carrying any AK it likes. Paired
 * with `serveWrappedKeys` to make the client adopt a server-chosen key.
 */
export const serveEnvelope = async (context: BrowserContext, wrappedCK: string): Promise<void> => {
  await context.route('**/v1/devices/me/envelope', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ trusted: true, wrappedCK }),
    })
  })
}

/**
 * A2 — serve a chosen wrapped-DEK keyring for `GET /encryption/keys`. Each entry
 * is `{ key_id, wrapped_key }`. Used to hand the client DEKs wrapped under an
 * attacker AK so that, once the attacker envelope is adopted, new writes encrypt
 * under a server-known key.
 */
export const serveWrappedKeys = async (
  context: BrowserContext,
  keys: Array<{ key_id: string; wrapped_key: string }>,
): Promise<void> => {
  await context.route('**/v1/encryption/keys', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ keys }),
    })
  })
}

/**
 * A2/A10 — lie about `scheme_version` in the encryption-metadata response,
 * preserving every other field. Models a malicious server trying to steer a
 * client's scheme decision (e.g. flip a set-up v2 device back to `1` to provoke
 * a re-migration / v1 downgrade). Fetches the real response first so only the
 * one field changes.
 */
export const forceSchemeVersion = async (context: BrowserContext, version: number): Promise<void> =>
  overrideEncryptionMetadata(context, { scheme_version: version })

/**
 * A2 — merge arbitrary fields into the app-config response (`GET /v1/config`),
 * preserving everything else. That route is public and exempt from the
 * app-version gate, so this is the cheapest lie a malicious server can tell.
 *
 * Exists for the THU-868 guard: `e2eeEnabled: false` once disabled the client's
 * whole upload-encode path on a provisioned device. Encryption is unconditional
 * now, so nothing served here may change what reaches the wire.
 */
export const overrideAppConfig = async (context: BrowserContext, overrides: Record<string, unknown>): Promise<void> => {
  await context.route('**/v1/config', async (route) => {
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    const body = (await response.json()) as Record<string, unknown>
    await route.fulfill({ response, json: { ...body, ...overrides } })
  })
}

/**
 * A2 — merge arbitrary fields into the encryption-metadata response
 * (`GET /encryption/canary`), preserving everything else. The general form of
 * `forceSchemeVersion`: models a server lying about any server-controlled
 * metadata input (`kdf_salt`, `recovery_*`, `key_version`, …) to probe whether
 * the client fails cleanly rather than downgrading or leaking.
 */
export const overrideEncryptionMetadata = async (
  context: BrowserContext,
  overrides: Record<string, unknown>,
): Promise<void> => {
  await context.route('**/v1/encryption/canary', async (route) => {
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    const body = (await response.json()) as Record<string, unknown>
    await route.fulfill({ response, json: { ...body, ...overrides } })
  })
}

// =============================================================================
// Recovery and passkey continuity
// =============================================================================

/** A pre-seal account the test minted, and the seal a trusted device would add to it. */
export type LegacyRecoveryAccount = {
  phrase: string
  /** Store a valid seal for this lineage, as a trusted device's phrase update would. */
  seal: () => Promise<void>
}

/**
 * Seed a scheme-2 account the way a pre-seal client left it: an untagged
 * `kdf_salt`, no seal, and a consistent AK, DEK "0", canary, signing
 * key and recovery attestation under a phrase the test chose. Recovering with
 * that phrase is the real legacy path, so the device that does it is unverified.
 * Call after sign-in (the user row must exist) and before sync setup.
 */
export const seedLegacyRecoveryAccount = async (userId: string): Promise<LegacyRecoveryAccount> => {
  const seed = generateRecoverySeed()
  const salt = crypto.getRandomValues(new Uint8Array(kdfSaltLength))
  // The continuity tag starts with 't'; a zero first byte can never carry it.
  salt[0] = 0
  const kdfSalt = uint8ArrayToBase64(salt)
  const recoveryKeys = await deriveRecoveryKeyPairFromSeed(seed, kdfSalt)
  const recoveryEcdhPublicKey = await exportPublicKey(recoveryKeys.ecdhPublicKey)
  const recoveryMlkemPublicKey = exportMlKemPublicKey(recoveryKeys.mlkemPublicKey)
  const ak = await generateAK(true)
  const dek0 = await generateDEK(true)
  const { canaryIv, canaryCtext, canaryKey } = await mintCanary(ak, userId)
  await seedV2Metadata(userId, {
    canaryIv,
    canaryCtext,
    signingPublicKey: (await deriveSigningKeyPair(canaryKey)).publicKeySpki,
    kdfSalt,
    recoveryEcdhPublicKey,
    recoveryMlkemPublicKey,
    recoveryWrappedAk: await wrapAK(ak, recoveryKeys.ecdhPublicKey, recoveryKeys.mlkemPublicKey, initialKeyId, 1),
    recoveryAttestation: await signRecoveryAttestation(canaryKey, {
      userId,
      kdfSalt,
      recoveryEcdhPublicKey,
      recoveryMlkemPublicKey,
    }),
    wrappedDek0: await wrapDEK(dek0, ak, initialKeyId),
  })
  return {
    phrase: encodeRecoverySeed(seed),
    seal: async () =>
      setRecoveryContinuity(userId, await sealRecoveryContinuity(dek0, recoveryKeys.continuityKey, userId)),
  }
}

/** Open the setup wizard on a signed-in device and pick recovery; returns the dialog. */
export const startPhraseRecovery = async (page: Page): Promise<Locator> => {
  const dialog = await startAdditionalDeviceSetup(page)
  await dialog.getByRole('button', { name: 'Use my recovery key' }).click()
  return dialog
}

/** Type a phrase into the open recovery step and submit it. */
export const submitRecoveryPhrase = async (dialog: Locator, phrase: string): Promise<void> => {
  await dialog.getByPlaceholder('word1 word2 word3 ...').fill(phrase)
  await dialog.getByRole('button', { name: 'Submit' }).click()
}

/** The key-store entry that marks keys this device adopted without verifying them. */
export const unverifiedMarker = 'thunderbolt_ak_unverified'

/** The strip across the content column that asks for a phrase update. */
export const securityNotice = (page: Page): Locator => page.getByRole('region', { name: 'Security notice' })

/** The Preferences card that reports the phrase, the passkey and this device's trust. */
export const recoveryStatusCard = (page: Page): Locator => page.locator('#recovery-phrase-status')

/**
 * Replace the phrase from the confirm dialog that is already open: send the
 * step-up code, enter it, then save the new phrase. Returns the new phrase.
 */
export const confirmPhraseUpdate = async (page: Page, email: string): Promise<string> => {
  const confirmation = page.getByRole('alertdialog')
  await expect(confirmation.getByText('Update your recovery phrase?')).toBeVisible()
  await confirmation.getByRole('button', { name: 'Send code' }).click()
  await completeStepUpCode(page, email)
  return acknowledgeRecoveryPhrase(page.getByRole('dialog').filter({ hasText: 'Save your new recovery phrase' }))
}

/**
 * Attach a CTAP2.1 platform authenticator with PRF to this page, so passkey
 * ceremonies run for real against the backend. Fails loudly when this Chromium
 * rejects the PRF option: a skipped passkey suite would look green.
 */
export const addVirtualPasskeyAuthenticator = async (page: Page): Promise<void> => {
  const session = await page.context().newCDPSession(page)
  await session.send('WebAuthn.enable')
  const options = {
    protocol: 'ctap2',
    ctap2Version: 'ctap2_1',
    transport: 'internal',
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
    hasPrf: true,
  } as const
  await session.send('WebAuthn.addVirtualAuthenticator', { options }).catch((error: Error) => {
    throw new Error(`This Chromium can't add a virtual authenticator with PRF: ${error.message}`)
  })
}

/** Log out from the account menu, choosing "Delete data from device". */
export const signOutDeletingData = async (page: Page): Promise<void> => {
  await page.getByRole('button', { name: 'Account menu' }).click()
  await page.getByRole('button', { name: 'Log out' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Log out' })).toBeVisible()
  await dialog.getByText('Delete data from device', { exact: true }).click()
  await dialog.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByPlaceholder('Email')).toBeVisible({ timeout: 30_000 })
}
