/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'

/** Remove every key the device holds, as if its key store had been lost. */
export const wipeLocalKeyStore = async (page: Page): Promise<void> => {
  await page.evaluate(async () => {
    const request = indexedDB.open('thunderbolt-keys')
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const transaction = database.transaction('keys', 'readwrite')
    transaction.objectStore('keys').clear()
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    })
    database.close()
  })
}

/** How many records the device's `thunderbolt-keys` store holds (0 after `wipeLocalKeyStore`). */
export const keyCount = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const request = indexedDB.open('thunderbolt-keys')
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const countRequest = database.transaction('keys', 'readonly').objectStore('keys').count()
    const count = await new Promise<number>((resolve, reject) => {
      countRequest.onsuccess = () => resolve(countRequest.result)
      countRequest.onerror = () => reject(countRequest.error)
    })
    database.close()
    return count
  })

/**
 * Delete only the key records whose name is in `names.equals` or starts with one of
 * `names.startsWith`, leaving the rest of the store (e.g. the primary key id pointer)
 * in place. Returns the names that remain.
 */
export const deleteKeyRecords = async (
  page: Page,
  names: { startsWith: string[]; equals: string[] },
): Promise<string[]> =>
  page.evaluate(async ({ startsWith, equals }) => {
    const request = indexedDB.open('thunderbolt-keys')
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const transaction = database.transaction('keys', 'readwrite')
    const store = transaction.objectStore('keys')
    const allKeys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const keysRequest = store.getAllKeys()
      keysRequest.onsuccess = () => resolve(keysRequest.result)
      keysRequest.onerror = () => reject(keysRequest.error)
    })
    const doomed = allKeys.filter(
      (key) => typeof key === 'string' && (equals.includes(key) || startsWith.some((prefix) => key.startsWith(prefix))),
    )
    for (const key of doomed) {
      store.delete(key)
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    })
    database.close()
    return allKeys.filter((key): key is string => typeof key === 'string' && !doomed.includes(key))
  }, names)

/** Flip the persisted `syncEnabled` without the wizard (which would begin the v1→v2 migration). */
export const persistSyncEnabled = async (page: Page): Promise<void> => {
  await page.evaluate(() => {
    const key = 'thunderbolt-local-settings'
    const stored = JSON.parse(localStorage.getItem(key) ?? '{}') as { state?: Record<string, unknown> }
    localStorage.setItem(key, JSON.stringify({ ...stored, state: { ...stored.state, syncEnabled: true } }))
  })
}

/**
 * Close the "Set up encrypted sync" wizard if it opens. A signed-in device that holds no keyring
 * is prompted to re-enroll on every launch, and the open dialog hides the rest of the
 * page from the accessibility tree, so a spec reading the UI after a reload or `goto` closes it
 * first, as a user would. Resolves without clicking when the wizard does not appear.
 */
export const dismissSyncSetup = async (page: Page): Promise<void> => {
  const wizard = page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
  const opened = await wizard
    .waitFor({ timeout: 5_000 })
    .then(() => true)
    .catch(() => false)
  if (!opened) {
    return
  }
  await wizard.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(wizard).toBeHidden()
}
