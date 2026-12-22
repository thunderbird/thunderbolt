/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { eq, sql } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { isInsertConflictError } from '../lib/sqlite-errors'
import { settingsTable } from '../db/tables'
import { hashSetting } from '../defaults/settings'
import type { VersionMarkerKey } from '../lib/reconcile-defaults'
import { getSettings } from '@shared/sync/dal/settings'
import { camelCased } from '../lib/utils'
import type { Setting } from '@/types'

export * from '@shared/sync/dal/settings'

/**
 * Gets all settings from the database
 */
export const getAllSettings = async (db: AnyDrizzleDatabase): Promise<Setting[]> => {
  return await db.select().from(settingsTable)
}

/**
 * Gets theme setting with proper typing
 */
export const getThemeSetting = async (
  db: AnyDrizzleDatabase,
  storageKey: string,
  defaultTheme: string,
): Promise<string> => {
  const settings = await getSettings(db, { [storageKey]: defaultTheme })
  const camelKey = camelCased(storageKey)
  return settings[camelKey]
}

/**
 * Check if a setting exists in the settings table
 */
export const hasSetting = async (db: AnyDrizzleDatabase, key: string): Promise<boolean> => {
  const result = await db
    .select({ count: sql<number>`count(*)` })
    .from(settingsTable)
    .where(eq(settingsTable.key, key))
    .get()
  return (result?.count ?? 0) > 0
}

/**
 * Whether every marker key in `targets` exists in `settingsTable` AND
 * holds a stored version at or above the target the caller supplied.
 * Used by the init pipeline (THU-677) to gate the returning-boot fast
 * path: the fast path skips `waitForInitialSync` and passes
 * `initialSyncCompleted: false` to reconcile, which collapses the
 * version gate to a no-op for populated tables. That is only safe
 * when there's no reconcile work pending — i.e. every marker already
 * matches whatever reconcile would pick this boot.
 *
 * Callers supply `targets` so the DAL doesn't have to know which
 * versions are relevant to this boot: the hook passes bundled versions
 * for tasks/skills/settings and the cached `/config` models version from
 * `pickModelsDefaults(useConfigStore.getState().config.defaults?.models)`
 * — which is exactly the version reconcile will compare against. With no
 * cached payload the models key is omitted: reconcile skips models then.
 *
 * Missing marker, one behind the target, or non-numeric → returns false
 * → init takes the fresh-await path, sync settles, reconcile runs with
 * `initialSyncCompleted: true`, and the marker advances (either
 * because reconcile mutated rows OR because it verified content is
 * already at target — see `reconcileDefaultsForTable`'s
 * `everyBundleRowAtTarget` result). Next boot the check returns true
 * and the fast path fires.
 *
 * A marker at or above its target (peer at a newer version) is safe
 * to skip on — reconcile would no-op via `rawCanOverwrite=false`
 * regardless.
 */
export const hasCurrentDefaultsVersions = async (
  db: AnyDrizzleDatabase,
  targets: Partial<Record<VersionMarkerKey, number>>,
): Promise<boolean> => {
  const rows = await db
    .select({ key: settingsTable.key, value: settingsTable.value })
    .from(settingsTable)
    .where(sql`${settingsTable.key} LIKE 'defaults_version.%'`)
  const stored = new Map(rows.map((r) => [r.key, r.value == null ? null : Number(r.value)]))
  return Object.entries(targets).every(([key, target]) => {
    const v = stored.get(key)
    return typeof v === 'number' && Number.isFinite(v) && v >= target
  })
}

/**
 * Create a setting only if it doesn't already exist
 * Does nothing if the setting already exists (preserves existing value)
 * Uses insert-then-catch-conflict to avoid TOCTOU race (PowerSync views don't support ON CONFLICT)
 */
export const createSetting = async (db: AnyDrizzleDatabase, key: string, value: string | null): Promise<void> => {
  try {
    await db.insert(settingsTable).values({ key, value })
  } catch (err) {
    if (!isInsertConflictError(err)) {
      throw err
    }
  }
}

/**
 * Delete a setting from the settings table
 * Useful for removing user overrides so the code default is used
 */
export const deleteSetting = async (db: AnyDrizzleDatabase, key: string): Promise<void> => {
  await db.delete(settingsTable).where(eq(settingsTable.key, key))
}

/**
 * Reset a setting to its default state
 */
export const resetSettingToDefault = async (
  db: AnyDrizzleDatabase,
  key: string,
  defaultSetting: Setting,
): Promise<void> => {
  // Compute the hash for the default setting so it shows as unmodified after reset
  const computedHash = hashSetting(defaultSetting)
  const { defaultHash, ...defaultFields } = defaultSetting
  await db
    .update(settingsTable)
    .set({ ...defaultFields, defaultHash: computedHash })
    .where(eq(settingsTable.key, key))
}
