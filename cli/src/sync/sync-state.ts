/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isRecord } from '../lib/json.ts'
import { readFileOrNull, removeSecureFile, writeSecureFile } from '../lib/secure-fs.ts'
import { syncStatePath } from '../paths.ts'

/** Whether sync is on, and the account that owns the local copy of the data. */
export type SyncSettings = { readonly enabled: boolean; readonly userId: string }

/** The recorded state, or null when sync was never turned on or the file is not a state this CLI wrote. */
export const loadSyncState = async (path: string = syncStatePath()): Promise<SyncSettings | null> => {
  const raw = await readFileOrNull(path)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed) || typeof parsed.enabled !== 'boolean' || typeof parsed.userId !== 'string') return null
    return { enabled: parsed.enabled, userId: parsed.userId }
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}

/** Records the state. Only `/sync on` and `/sync off` call it. */
export const storeSyncState = (state: SyncSettings, path: string = syncStatePath()): Promise<void> =>
  writeSecureFile(path, `${JSON.stringify(state)}\n`)

/** Deletes the state file. */
export const removeSyncState = (path: string = syncStatePath()): Promise<void> => removeSecureFile(path)
