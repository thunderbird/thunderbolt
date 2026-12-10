/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgProviderConnection } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDeploymentConnectionReader, hasDeploymentConnection } from './deployment-connections'

describe('createDeploymentConnectionReader', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    await cleanup()
  })

  const read = createDeploymentConnectionReader

  it('reads a live, enabled deployment connection with the key bound to its URL', async () => {
    const id = await seedDeploymentConnection(db, { provider: 'anthropic', key: 'sk-ant-stored-key-0123' })
    expect(await read(db)('anthropic')).toEqual({
      id,
      url: 'https://api.anthropic.com/',
      key: 'sk-ant-stored-key-0123',
    })
  })

  it('binds a plain-http URL by its exact string', async () => {
    const url = 'http://llm.internal:8080/'
    await seedDeploymentConnection(db, { provider: 'anthropic', url, key: 'short1' })
    expect(await read(db)('anthropic')).toMatchObject({ url, key: 'short1' })
  })

  it.each([
    ['off', { enabled: false }],
    ['removed', { deletedAt: new Date() }],
    ['an admin connection', { origin: 'admin' as const }],
  ])('reads a connection that is %s as null', async (_state, change) => {
    await seedDeploymentConnection(db, { provider: 'anthropic', key: 'sk-ant-stored-key-0123' })
    await db.update(orgProviderConnection).set(change)
    expect(await read(db)('anthropic')).toBeNull()
  })

  it.each(['anthropic', 'tinfoil', 'fireworks', 'exa'] as const)(
    'reads %s as null when it has no key, or a key bound elsewhere, so no SDK falls back to the env',
    async (provider) => {
      await seedDeploymentConnection(db, { provider })
      expect(await read(db)(provider)).toBeNull()
      await db.delete(orgProviderConnection)
      await seedDeploymentConnection(db, { provider, key: 'stored-key-0123', boundUrl: 'https://elsewhere.test/' })
      expect(await read(db)(provider)).toBeNull()
    },
  )

  it('reads Haystack with no key as `key: null`, with its workspace', async () => {
    const id = await seedDeploymentConnection(db, { provider: 'haystack', workspace: 'docs' })
    expect(await read(db)('haystack')).toEqual({
      id,
      url: 'https://haystack.example.test/',
      key: null,
      workspace: 'docs',
    })
  })

  it('reads a change on the next call', async () => {
    await seedDeploymentConnection(db, { provider: 'exa', key: 'exa-stored-key-0123' })
    const reader = read(db)
    expect(await reader('exa')).not.toBeNull()
    await db.update(orgProviderConnection).set({ enabled: false }).where(eq(orgProviderConnection.provider, 'exa'))
    expect(await reader('exa')).toBeNull()
  })
})

describe('hasDeploymentConnection', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    await cleanup()
  })

  it('counts a row that is off, has no key or is removed', async () => {
    expect(await hasDeploymentConnection(db, 'tinfoil')).toBe(false)
    await seedDeploymentConnection(db, { provider: 'tinfoil', enabled: false })
    expect(await hasDeploymentConnection(db, 'tinfoil')).toBe(true)
    await db.update(orgProviderConnection).set({ deletedAt: new Date() })
    expect(await hasDeploymentConnection(db, 'tinfoil')).toBe(true)
    expect(await hasDeploymentConnection(db, 'exa')).toBe(false)
  })
})
