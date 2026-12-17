/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgBranding } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import type { StoredBranding } from '@shared/admin-api'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createBrandingAssets } from './assets'
import { currentBranding, setCurrentBranding } from './current'

const face = {
  family: 'DM Sans',
  style: 'normal' as const,
  weight: '100 900',
  unicodeRange: 'U+0000-00FF',
  file: '0123456789abcdef0123456789abcdef.woff2',
}
const lightFile = 'fedcba9876543210fedcba9876543210.png'
const darkFile = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg'
const base64 = (text: string) => Buffer.from(text).toString('base64')

const stored: StoredBranding = {
  appName: 'Acme',
  logo: {
    light: { file: lightFile, type: 'image/png', name: 'light.png', size: 3 },
    dark: { file: darkFile, type: 'image/svg+xml', name: 'dark.svg', size: 6 },
  },
}
const files = {
  [face.file]: { type: 'font/woff2', data: base64('WOFF') },
  [lightFile]: { type: 'image/png', data: base64('PNG') },
  [darkFile]: { type: 'image/svg+xml', data: base64('<svg/>') },
}

describe('createBrandingAssets', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    setCurrentBranding(undefined)
    await cleanup()
  })

  const insert = () =>
    db.insert(orgBranding).values({
      orgId: getCurrentOrganizationId(),
      value: stored,
      fontFaces: [face],
      files,
    })

  it('serves nothing while there is no row', async () => {
    const assets = createBrandingAssets(db)
    await assets.refresh()
    expect(assets.branding()).toBeUndefined()
    expect(assets.fonts()).toBeUndefined()
    expect(assets.logo()).toBeUndefined()
    expect(assets.file(lightFile)).toBeUndefined()
    expect(currentBranding()).toBeUndefined()
  })

  it('loads the row, serving decoded bytes by content name and publishing the snapshot', async () => {
    await insert()
    const assets = createBrandingAssets(db)
    await assets.refresh()

    expect(assets.branding()).toEqual(stored)
    expect(currentBranding()).toEqual(stored)
    expect(assets.fonts()).toEqual([face])
    expect(assets.logo()).toEqual({
      light: { file: lightFile, type: 'image/png' },
      dark: { file: darkFile, type: 'image/svg+xml' },
    })
    const png = assets.file(lightFile)
    expect(png?.type).toBe('image/png')
    expect(new TextDecoder().decode(png?.bytes)).toBe('PNG')
    expect(assets.file('ffffffffffffffffffffffffffffffff.png')).toBeUndefined()
  })

  it('reloads only when updated_at changes', async () => {
    await insert()
    const assets = createBrandingAssets(db)
    await assets.refresh()

    // A change that leaves updated_at alone is not noticed: nothing is reloaded.
    await db
      .update(orgBranding)
      .set({ value: { ...stored, appName: 'Sneaky' }, updatedAt: (await db.select().from(orgBranding))[0].updatedAt })
      .where(eq(orgBranding.orgId, getCurrentOrganizationId()))
    await assets.refresh()
    expect(assets.branding()?.appName).toBe('Acme')

    await db
      .update(orgBranding)
      .set({ value: { ...stored, appName: 'Renamed' }, updatedAt: new Date(Date.now() + 5_000) })
      .where(eq(orgBranding.orgId, getCurrentOrganizationId()))
    await assets.refresh()
    expect(assets.branding()?.appName).toBe('Renamed')
    expect(currentBranding()?.appName).toBe('Renamed')
  })

  it('drops everything when the row disappears', async () => {
    await insert()
    const assets = createBrandingAssets(db)
    await assets.refresh()
    await db.delete(orgBranding)
    await assets.refresh()
    expect(assets.branding()).toBeUndefined()
    expect(assets.file(lightFile)).toBeUndefined()
    expect(currentBranding()).toBeUndefined()
  })

  it('has no logo manifest and no fonts until they are stored', async () => {
    await db.insert(orgBranding).values({ orgId: getCurrentOrganizationId(), value: { appName: 'Acme' } })
    const assets = createBrandingAssets(db)
    await assets.refresh()
    expect(assets.logo()).toBeUndefined()
    expect(assets.fonts()).toBeUndefined()
  })
})
