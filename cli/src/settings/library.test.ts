/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { eq, sql } from 'drizzle-orm'
import { modelProfilesTable, modelsTable, settingsTable } from '../../../shared/sync/tables.ts'
import { openLocalDatabase, type LocalDatabase } from '../db/open.ts'
import { sharedTestHome } from '../db/test-home.ts'
import {
  createSettingsLibrary,
  pickSyncedEffort,
  pickSyncedModel,
  readSyncedEffort,
  type SettingsSnapshot,
} from './library.ts'

const vendoredSqlite = join(import.meta.dir, '../../vendor/libsqlite3.dylib')
const missingVendoredSqlite = process.platform === 'darwin' && !existsSync(vendoredSqlite)

const caps = { efforts: ['none', 'low', 'medium', 'high'] } as const

describe('pickSyncedEffort', () => {
  it('prefers the saved effort, then the profile, then medium', () => {
    const profile = { reasoningEffort: 'low' }

    expect(pickSyncedEffort('high', profile, caps)).toBe('high')
    expect(pickSyncedEffort(null, profile, caps)).toBe('low')
    expect(pickSyncedEffort(null, null, caps)).toBe('medium')
  })

  it('ignores a saved effort the model does not support and a profile that cannot be represented', () => {
    expect(pickSyncedEffort('xhigh', { reasoningEffort: 'low' }, caps)).toBe('low')
    expect(pickSyncedEffort(null, { reasoningEffort: 'max' }, caps)).toBe('medium')
  })

  it('treats an undecryptable profile as no profile', () => {
    expect(pickSyncedEffort(null, '__enc:abc' as never, caps)).toBe('medium')
  })

  it('has no effort for a model without reasoning control', () => {
    expect(pickSyncedEffort('high', { reasoningEffort: 'low' }, { efforts: [] })).toBeUndefined()
  })
})

describe('pickSyncedModel', () => {
  const synced = (selectedModel: string | null): SettingsSnapshot => ({ selectedModel })

  it('picks a changed id on the managed provider', () => {
    expect(pickSyncedModel(synced('m2'), 'thunderbolt', 'm1', null)).toBe('m2')
  })

  it('never follows on a BYOK provider or without a provider', () => {
    expect(pickSyncedModel(synced('m2'), 'byok-work', 'm1', null)).toBeNull()
    expect(pickSyncedModel(synced('m2'), null, 'm1', null)).toBeNull()
  })

  it('ignores an empty or encrypted value', () => {
    expect(pickSyncedModel(synced(null), 'thunderbolt', 'm1', null)).toBeNull()
    expect(pickSyncedModel(synced(''), 'thunderbolt', 'm1', null)).toBeNull()
    expect(pickSyncedModel(synced('__enc:abc'), 'thunderbolt', 'm1', null)).toBeNull()
  })

  it('skips the bound id and an id already attempted', () => {
    expect(pickSyncedModel(synced('m1'), 'thunderbolt', 'm1', null)).toBeNull()
    expect(pickSyncedModel(synced('m2'), 'thunderbolt', 'm1', 'm2')).toBeNull()
    expect(pickSyncedModel(synced('m3'), 'thunderbolt', 'm1', 'm2')).toBe('m3')
  })
})

describe.skipIf(missingVendoredSqlite)('settings library over a database', () => {
  let database: LocalDatabase | undefined

  afterAll(async () => {
    await rm(sharedTestHome, { recursive: true, force: true })
  })
  afterEach(async () => {
    if (database) {
      await database.db.delete(settingsTable)
      await database.db.delete(modelsTable)
      await database.db.delete(modelProfilesTable)
      await database.close()
    }
    database = undefined
  })

  const open = async () => {
    database = await openLocalDatabase({ home: sharedTestHome })
    return database
  }

  const nextSnapshot = (library: ReturnType<typeof createSettingsLibrary>): Promise<SettingsSnapshot> =>
    new Promise((resolve) => {
      const unsubscribe = library.subscribe((snapshot) => {
        unsubscribe()
        resolve(snapshot)
      })
    })

  it('follows the selected model and notifies on a model or profile change too', async () => {
    const { db, powerSync } = await open()
    const library = createSettingsLibrary()
    const first = nextSnapshot(library)
    library.watch({ db, powerSync }, () => {})
    expect((await first).selectedModel).toBeNull()

    const set = nextSnapshot(library)
    await db.insert(settingsTable).values({ key: 'selected_model', value: 'm1' })
    expect((await set).selectedModel).toBe('m1')

    const modelChanged = nextSnapshot(library)
    await db.insert(modelsTable).values({ id: 'm1', reasoningEffort: 'low' })
    expect((await modelChanged).selectedModel).toBe('m1')

    const profileChanged = nextSnapshot(library)
    await db.insert(modelProfilesTable).values({ modelId: 'm1', providerOptions: { reasoningEffort: 'high' } })
    expect((await profileChanged).selectedModel).toBe('m1')

    const changed = nextSnapshot(library)
    await db.update(settingsTable).set({ value: 'm2' }).where(eq(settingsTable.key, 'selected_model'))
    expect((await changed).selectedModel).toBe('m2')
    library.stop()
  })

  it('reads the saved effort, falls back to the profile, and survives an unreadable profile', async () => {
    const opened = await open()
    const { db } = opened
    await db.insert(modelsTable).values([{ id: 'saved', reasoningEffort: 'high' }, { id: 'plain' }])
    await db.insert(modelProfilesTable).values([
      { modelId: 'saved', providerOptions: { reasoningEffort: 'low' } },
      { modelId: 'plain', providerOptions: { reasoningEffort: 'low' } },
    ])

    expect(await readSyncedEffort(opened, 'saved', caps)).toBe('high')
    expect(await readSyncedEffort(opened, 'plain', caps)).toBe('low')
    expect(await readSyncedEffort(opened, 'unknown', caps)).toBe('medium')

    await db.update(modelProfilesTable).set({ providerOptions: '__enc:abc' as never }).where(eq(modelProfilesTable.modelId, 'plain'))
    expect(await readSyncedEffort(opened, 'plain', caps)).toBe('medium')
  })

  it('falls back when the stored profile is a raw encrypted value that cannot be parsed', async () => {
    const opened = await open()
    await opened.db.insert(modelsTable).values({ id: 'raw' })
    await opened.db.insert(modelProfilesTable).values({ modelId: 'raw', providerOptions: { reasoningEffort: 'low' } })
    await opened.db.run(sql`UPDATE model_profiles SET provider_options = '__enc:abc' WHERE id = 'raw'`)

    expect(await readSyncedEffort(opened, 'raw', caps)).toBe('medium')
  })

  it('reads the effort by row id only, never by a slug another row carries', async () => {
    const opened = await open()
    await opened.db.insert(modelsTable).values({ id: 'row-1', model: 'one-slug', reasoningEffort: 'high' })

    expect(await readSyncedEffort(opened, 'row-1', caps)).toBe('high')
    expect(await readSyncedEffort(opened, 'one-slug', caps)).toBe('medium')
  })

  it('stops updating after stop()', async () => {
    const { db, powerSync } = await open()
    const library = createSettingsLibrary()
    const first = nextSnapshot(library)
    let handler: { onChange: () => Promise<void> } | undefined
    let watchSignal: AbortSignal | undefined
    const spy = {
      onChange: (...[onChange, options]: Parameters<typeof powerSync.onChange>) => {
        handler = onChange as typeof handler
        watchSignal = options?.signal
        return powerSync.onChange(onChange, options)
      },
    }
    library.watch({ db, powerSync: spy as typeof powerSync }, () => {})
    await first

    library.stop()
    await db.insert(settingsTable).values({ key: 'selected_model', value: 'late' })
    await handler!.onChange()

    expect(watchSignal?.aborted).toBe(true)
    expect(library.current().selectedModel).toBeNull()
  })
})

describe('createSettingsLibrary with a fake database', () => {
  const fakeDatabase = (where: () => Promise<unknown>) => {
    const handlers: { onChange: () => Promise<void> }[] = []
    const tables: string[][] = []
    const database = {
      db: { select: () => ({ from: () => ({ where }) }) },
      powerSync: {
        onChange: (handler: { onChange: () => Promise<void> }, options: { tables: string[] }) => {
          handlers.push(handler)
          tables.push(options.tables)
          return () => {}
        },
      },
    }
    return { database: database as never, handlers, tables }
  }

  it('watches the settings, models and profiles tables', () => {
    const { database, tables } = fakeDatabase(async () => [])
    createSettingsLibrary().watch(database, () => {})

    expect(tables).toEqual([['settings', 'models', 'model_profiles']])
  })

  it('drops a read that is still in flight at stop()', async () => {
    const warnings: string[] = []
    const release = Promise.withResolvers<void>()
    const { database, handlers } = fakeDatabase(() => release.promise.then(() => [{ key: 'selected_model', value: 'x' }]))
    const library = createSettingsLibrary()
    library.watch(database, (message) => warnings.push(message))
    const read = handlers[0]!.onChange()

    library.stop()
    release.resolve()
    await read

    expect(library.current().selectedModel).toBeNull()
    expect(warnings).toEqual([])
  })

  it('resolves watch() after the first read, also when it fails, keeping the last snapshot', async () => {
    const warnings: string[] = []
    const { database } = fakeDatabase(() => Promise.reject(new Error('boom')))
    const library = createSettingsLibrary()
    await library.watch(database, (message) => warnings.push(message))

    expect(warnings).toEqual(['Warning: could not read your settings (boom).\n'])
    expect(library.current().selectedModel).toBeNull()
  })
})
