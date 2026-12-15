/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { v7 as uuid } from 'uuid'
import { cloudHistoryPageSize } from '../../shared/cloud-history'
import { expect, test } from './fixtures'
import { encodeAAD } from '../../shared/e2ee-types'
import { encrypt, unwrapAK, unwrapDEK } from '../../src/crypto/primitives'
import { decodeRecoveryKey, deriveRecoveryKeyPairFromSeed } from '../../src/crypto/recovery-key'
import { formatWireValue } from '../../src/db/encryption/wire-format'
import {
  sql,
  getEncryptionServerSnapshot,
  getKdfSalt,
  getTaskIds,
  waitForEncryptedSetting,
  waitForNewEncryptedTasks,
  waitForUserId,
} from './db'
import { completeFirstDeviceSetup, createE2eeEmail, createTask, enableTasks, loginViaConsumerOtp } from './helpers'

test.beforeEach(async ({ page }) => {
  // Isolate the policy from other workers sharing the organization. Authentication,
  // uploads, credentials and both sync directions still go through the real stack.
  await page.route('**/v1/config', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), cloudStorage: true } })
  })
})

test('cloud storage syncs encrypted changes across reloads without a browser database file', async ({ page }) => {
  const email = createE2eeEmail()
  await loginViaConsumerOtp(page, email)
  const userId = await waitForUserId(email)
  // Dismissing setup after sign-in must leave a way back, even if Settings is hidden.
  await page.getByRole('button', { name: 'Enable cloud sync' }).click()
  const setup = page.getByRole('dialog', { name: 'Set up encrypted sync' })
  await expect(setup).toBeVisible()
  await setup.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(setup).toBeHidden()
  const token = page.waitForResponse(
    (response) => response.url().includes('/powersync/token?storage=memory') && response.ok(),
  )
  await completeFirstDeviceSetup(page)
  await token
  await expect(page.getByRole('switch', { name: 'Sync This Device With Cloud' })).toBeDisabled()
  await enableTasks(page)
  await waitForEncryptedSetting(userId, 'experimental_feature_tasks')
  const before = await getTaskIds(userId)
  const title = `Cloud task ${crypto.randomUUID()}`
  await createTask(page, title)
  const saved = await waitForNewEncryptedTasks(userId, before)
  expect(saved.some((row) => row.item?.startsWith('__enc:v2:'))).toBe(true)
  await page.reload()
  await expect(page.getByText(title, { exact: true })).toBeVisible({ timeout: 30000 })
  const storage = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    const files: string[] = []
    for await (const name of root.keys()) {
      files.push(name)
    }
    const stores = (await indexedDB.databases()).map((db) => db.name)
    return { files, stores }
  })
  expect(storage.files).toEqual([])
  expect(storage.stores).toEqual(['thunderbolt-keys'])
})

/** Seal fixture cells with the test account's key and row binding. Plaintext rows are quarantined. */
const fixtureEncoder = async (userId: string, phrase: string) => {
  const { recoveryWrappedAk, primaryKeyId, wrappedKeys } = await getEncryptionServerSnapshot(userId)
  if (!recoveryWrappedAk) {
    throw new Error('Expected first device setup to finish')
  }
  const keys = await deriveRecoveryKeyPairFromSeed(decodeRecoveryKey(phrase), await getKdfSalt(userId))
  const { ak } = await unwrapAK(recoveryWrappedAk, keys.ecdhPrivateKey, keys.mlkemSecretKey)
  const dek = await unwrapDEK(wrappedKeys[primaryKeyId], ak, primaryKeyId)
  return async (table: string, column: string, id: string, value: string) => {
    const { iv, ciphertext } = await encrypt(value, dek, encodeAAD(table, column, id, primaryKeyId))
    return formatWireValue(primaryKeyId, iv, ciphertext)
  }
}

test('Recents appends five older cloud chats at a time and can reopen a chat after reload', async ({ page }) => {
  const email = createE2eeEmail()
  await loginViaConsumerOtp(page, email)
  const userId = await waitForUserId(email)
  const phrase = await completeFirstDeviceSetup(page)
  const encode = await fixtureEncoder(userId, phrase)
  const now = Date.now()
  const threads = Array.from({ length: cloudHistoryPageSize + 7 }, (_, index) => ({
    id: uuid({ msecs: now - 60000 * index }),
    user_id: userId,
    title: 'Weekly plan ' + index,
  }))
  const oldest = threads[threads.length - 1]
  const content = 'Check the room booking for Friday'
  const rows = await Promise.all(
    threads.map(async (thread) => ({
      ...thread,
      title: await encode('chat_threads', 'title', thread.id, thread.title),
    })),
  )
  const id = uuid({ msecs: now - 60000 * (threads.length - 1) + 100 })
  const message = {
    id,
    user_id: userId,
    chat_thread_id: oldest.id,
    role: 'user',
    content: await encode('chat_messages', 'content', id, content),
    parts: await encode('chat_messages', 'parts', id, JSON.stringify([{ type: 'text', text: content }])),
  }
  await sql`insert into powersync.chat_threads ${sql(rows)}`
  await sql`insert into powersync.chat_messages ${sql(message)}`

  await page.goto('/chats/new')
  const newest = page.getByText(threads[0].title, { exact: true })
  const last = page.getByText(oldest.title, { exact: true })
  await expect(newest).toBeVisible({ timeout: 30000 })
  await expect(last).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Recents', exact: true })).toBeVisible()
  await expect(page.getByText('Cloud history', { exact: true })).toHaveCount(0)
  const more = page.getByRole('button', { name: 'Show more recent chats' })
  const less = page.getByRole('button', { name: 'Show fewer recent chats' })
  const previous = page.getByText(threads[cloudHistoryPageSize - 1].title, { exact: true })
  const appended = page.getByText(threads[cloudHistoryPageSize + 4].title, { exact: true })
  await more.click()
  await expect(previous).toBeVisible()
  await expect(appended).toBeVisible({ timeout: 30000 })
  await expect(last).toHaveCount(0)
  await more.click()
  await expect(last).toBeVisible({ timeout: 30000 })
  await less.click()
  await expect(last).toHaveCount(0)
  await expect(previous).toBeVisible()
  await more.click()
  await expect(appended).toBeVisible({ timeout: 30000 })
  await more.click()
  await last.click()
  await expect(page.getByText(content, { exact: true })).toBeVisible({ timeout: 30000 })
  await page.reload()
  await expect(newest).toBeVisible({ timeout: 30000 })
  await expect(page.getByText(content, { exact: true })).toBeVisible({ timeout: 30000 })
})
