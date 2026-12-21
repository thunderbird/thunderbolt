/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSyncState, removeSyncState, storeSyncState } from './sync-state.ts'

describe('sync state', () => {
  let dir: string
  let path: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tb-sync-state-'))
    path = join(dir, 'sync.json')
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('reads nothing before sync was ever turned on', async () => {
    expect(await loadSyncState(path)).toBeNull()
  })

  it('round-trips what was stored', async () => {
    await storeSyncState({ enabled: true, userId: 'user-1' }, path)
    expect(await loadSyncState(path)).toEqual({ enabled: true, userId: 'user-1' })

    await storeSyncState({ enabled: false, userId: 'user-1' }, path)
    expect(await loadSyncState(path)).toEqual({ enabled: false, userId: 'user-1' })
  })

  it.each([
    ['malformed JSON', '{nope'],
    ['a non-object', '[]'],
    ['a missing owner', '{"enabled":true}'],
    ['a non-boolean flag', '{"enabled":"yes","userId":"user-1"}'],
  ])('reads %s as no state', async (_case, contents) => {
    await writeFile(path, contents)
    expect(await loadSyncState(path)).toBeNull()
  })

  it('removes the file, and removing it twice is fine', async () => {
    await storeSyncState({ enabled: true, userId: 'user-1' }, path)
    await removeSyncState(path)
    await removeSyncState(path)
    expect(await loadSyncState(path)).toBeNull()
  })
})
