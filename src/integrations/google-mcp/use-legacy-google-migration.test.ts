/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { invalidateIdentityLifetime } from '@/lib/identity-lifetime'
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { migrateLegacyGoogleConnection } from './migrate-legacy'
import { canReachGoogleRelay, runLegacyGoogleMigration } from './use-legacy-google-migration'

type Migrate = typeof migrateLegacyGoogleConnection

const db = {} as AnyDrizzleDatabase
/** Lets the fire-and-forget run finish its awaits; the test clock does not advance timers. */
const settle = async () => {
  for (let tick = 0; tick < 10; tick++) {
    await Promise.resolve()
  }
}

/** A migration that waits until released, recording the signal it was given. */
const pausedMigration = (result: () => boolean) => {
  const seen: { signal?: AbortSignal } = {}
  const gate = Promise.withResolvers<void>()
  const migrate = mock<Migrate>(async (_db, options) => {
    seen.signal = options?.signal
    await gate.promise
    options?.signal?.throwIfAborted()
    return result()
  })
  return { migrate, seen, release: gate.resolve }
}

afterEach(() => {
  mock.restore()
})

describe('runLegacyGoogleMigration', () => {
  it('refreshes the integration status after moving a connection', async () => {
    const onMigrated = mock(async () => {})
    runLegacyGoogleMigration({ db, onMigrated, migrate: mock<Migrate>(async () => true) })
    await settle()
    expect(onMigrated).toHaveBeenCalledTimes(1)
  })

  it('logs a failure and leaves the status alone', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const onMigrated = mock(async () => {})
    const migrate = mock<Migrate>(async () => {
      throw new Error('offline')
    })
    runLegacyGoogleMigration({ db, onMigrated, migrate })
    await settle()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(onMigrated).not.toHaveBeenCalled()
  })

  it.each([
    ['unmounted', (cancel: () => void) => cancel()],
    ['signed out', () => invalidateIdentityLifetime()],
  ])('abandons the run silently once %s', async (_, interrupt) => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const onMigrated = mock(async () => {})
    const { migrate, seen, release } = pausedMigration(() => true)
    const cancel = runLegacyGoogleMigration({ db, onMigrated, migrate })
    interrupt(cancel)
    release()
    await settle()
    expect(seen.signal?.aborted).toBe(true)
    expect(onMigrated).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('canReachGoogleRelay', () => {
  it('runs standalone at once, through the public relay', () => {
    expect(canReachGoogleRelay({ hasServer: false, isAuthenticated: false })).toBe(true)
  })

  it('waits for the selected server session', () => {
    expect(canReachGoogleRelay({ hasServer: true, isAuthenticated: false })).toBe(false)
    expect(canReachGoogleRelay({ hasServer: true, isAuthenticated: true })).toBe(true)
  })
})
