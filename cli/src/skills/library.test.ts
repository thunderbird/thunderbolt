/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { builtInSkillIdPrefix } from '../../../shared/defaults/skill-names.ts'
import type { Skill } from '../../../shared/sync/dal/types.ts'
import { skillsTable } from '../../../shared/sync/tables.ts'
import { openLocalDatabase, type LocalDatabase } from '../db/open.ts'
import { sharedTestHome } from '../db/test-home.ts'
import { createSkillLibrary, selectCliSkills, type SkillSnapshot } from './library.ts'

const vendoredSqlite = join(import.meta.dir, '../../vendor/libsqlite3.dylib')
const missingVendoredSqlite = process.platform === 'darwin' && !existsSync(vendoredSqlite)

const row = (overrides: Partial<Skill> & { id: string }): Skill => ({
  name: 'review',
  label: null,
  description: 'Review code',
  instruction: 'Review the diff.',
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
  ...overrides,
})

describe('selectCliSkills', () => {
  it('offers every enabled own skill with a valid slug and an instruction', () => {
    const { skills } = selectCliSkills([row({ id: 'a', name: 'review' }), row({ id: 'b', name: 'ship-it' })])

    expect(skills.map(({ name }) => name)).toEqual(['review', 'ship-it'])
    expect(skills[0]).toEqual({ name: 'review', description: 'Review code', instruction: 'Review the diff.' })
  })

  it('leaves out disabled, built-in, encrypted, badly named and empty rows', () => {
    const { skills } = selectCliSkills([
      row({ id: 'a', name: 'off', enabled: 0 }),
      row({ id: `${builtInSkillIdPrefix}000000000001`, name: 'weather' }),
      row({ id: 'c', name: '__enc:abc' }),
      row({ id: 'c2', name: 'enc-desc', description: '__enc:abc' }),
      row({ id: 'c3', name: 'enc-body', instruction: '__enc:abc' }),
      row({ id: 'd', name: 'Bad Name' }),
      row({ id: 'e', name: 'blank', instruction: '  \n' }),
      row({ id: 'f', name: 'kept' }),
    ])

    expect(skills.map(({ name }) => name)).toEqual(['kept'])
  })

  it('labels a name taken by a built-in command instead of dropping it', () => {
    const snapshot = selectCliSkills([row({ id: 'a', name: 'sync' }), row({ id: 'b', name: 'review' })])

    expect(snapshot.skills.map(({ name }) => name)).toEqual(['sync', 'review'])
    expect(snapshot.shadowed).toEqual(['sync'])
  })
})

describe.skipIf(missingVendoredSqlite)('createSkillLibrary', () => {
  let database: LocalDatabase | undefined

  afterAll(async () => {
    await rm(sharedTestHome, { recursive: true, force: true })
  })
  afterEach(async () => {
    if (database) {
      await database.db.delete(skillsTable)
      await database.close()
    }
    database = undefined
  })

  const open = async () => {
    database = await openLocalDatabase({ home: sharedTestHome })
    return database
  }

  /** Resolves with the next snapshot a listener sees. */
  const nextSnapshot = (library: ReturnType<typeof createSkillLibrary>): Promise<SkillSnapshot> =>
    new Promise((resolve) => {
      const unsubscribe = library.subscribe((snapshot) => {
        unsubscribe()
        resolve(snapshot)
      })
    })

  const names = (snapshot: SkillSnapshot) => snapshot.skills.map(({ name }) => name)

  it('follows creates, edits, disables and deletes without a restart', async () => {
    const { db, powerSync } = await open()
    const library = createSkillLibrary()
    const first = nextSnapshot(library)
    library.watch({ db, powerSync }, () => {})
    expect(library.current().skills).toEqual([])
    expect(names(await first)).toEqual([])

    const created = nextSnapshot(library)
    await db.insert(skillsTable).values(row({ id: 's1', name: 'review' }))
    expect(names(await created)).toEqual(['review'])

    const edited = nextSnapshot(library)
    await db.update(skillsTable).set({ description: 'Review fast' }).where(eq(skillsTable.id, 's1'))
    expect((await edited).skills[0]?.description).toBe('Review fast')

    const disabled = nextSnapshot(library)
    await db.update(skillsTable).set({ enabled: 0 }).where(eq(skillsTable.id, 's1'))
    expect(names(await disabled)).toEqual([])

    const enabled = nextSnapshot(library)
    await db.update(skillsTable).set({ enabled: 1 }).where(eq(skillsTable.id, 's1'))
    expect(names(await enabled)).toEqual(['review'])

    const deleted = nextSnapshot(library)
    await db.update(skillsTable).set({ deletedAt: '2026-01-01T00:00:00Z' }).where(eq(skillsTable.id, 's1'))
    expect(names(await deleted)).toEqual([])
    library.stop()
  })

  it('stops updating after stop()', async () => {
    const { db, powerSync } = await open()
    const library = createSkillLibrary()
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
    await db.insert(skillsTable).values(row({ id: 's1', name: 'late' }))
    await handler!.onChange()

    expect(watchSignal?.aborted).toBe(true)
    expect(library.current().skills).toEqual([])
  })

  it('drops a read that is still in flight at stop()', async () => {
    const warnings: string[] = []
    const handlers: { onChange: () => Promise<void> }[] = []
    const release = Promise.withResolvers<void>()
    const library = createSkillLibrary()
    const fake = {
      // The read completes only after stop(): its result must be dropped.
      db: {
        select: () => ({
          from: () => ({ where: () => ({ orderBy: () => release.promise.then(() => [row({ id: 'x' })]) }) }),
        }),
      },
      powerSync: {
        onChange: (handler: { onChange: () => Promise<void> }) => {
          handlers.push(handler)
          return () => {}
        },
      },
    }
    library.watch(fake as never, (message) => warnings.push(message))
    const read = handlers[0]!.onChange()

    library.stop()
    release.resolve()
    await read

    expect(library.current().skills).toEqual([])
    expect(warnings).toEqual([])
  })

  it('keeps the last snapshot and warns when a read fails', async () => {
    const warnings: string[] = []
    const handlers: { onChange: () => Promise<void> }[] = []
    const library = createSkillLibrary()
    const fake = {
      db: { select: () => ({ from: () => ({ where: () => ({ orderBy: () => Promise.reject(new Error('boom')) }) }) }) },
      powerSync: {
        onChange: (handler: { onChange: () => Promise<void> }) => {
          handlers.push(handler)
          return () => {}
        },
      },
    }
    await library.watch(fake as never, (message) => warnings.push(message))
    expect(warnings).toEqual(['Warning: could not read your skills (boom).\n'])
    warnings.length = 0
    await handlers[0]!.onChange()

    expect(warnings).toEqual(['Warning: could not read your skills (boom).\n'])
    expect(library.current().skills).toEqual([])
  })

  it('resolves watch() only after the first read, and also when it fails', async () => {
    const release = Promise.withResolvers<void>()
    const fakeDatabase = (orderBy: () => Promise<unknown>) =>
      ({
        db: { select: () => ({ from: () => ({ where: () => ({ orderBy }) }) }) },
        powerSync: { onChange: () => () => {} },
      }) as never

    const loaded = createSkillLibrary()
    let ready = false
    const watching = loaded
      .watch(
        fakeDatabase(() => release.promise.then(() => [row({ id: 's1', name: 'review' })])),
        () => {},
      )
      .then(() => {
        ready = true
      })
    await Promise.resolve()
    expect(ready).toBe(false)
    release.resolve()
    await watching
    expect(names(loaded.current())).toEqual(['review'])

    const warnings: string[] = []
    const failing = createSkillLibrary()
    await failing.watch(
      fakeDatabase(() => Promise.reject(new Error('boom'))),
      (message) => warnings.push(message),
    )
    expect(warnings).toHaveLength(1)
    expect(failing.current().skills).toEqual([])
  })
})
