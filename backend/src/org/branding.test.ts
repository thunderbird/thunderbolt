/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, orgBranding } from '@/db/schema'
import { brandingLogoMaxBytes } from '@shared/branding'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import { insertTestUsers } from '@/test-utils/identity'
import type { BrandingLogoInput, StoredBranding } from '@shared/admin-api'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { getOrgBranding, saveOrgBranding, type SaveBrandingRequest } from './branding'

const adminId = 'branding-admin'
const png = (text = 'png-bytes'): BrandingLogoInput => ({
  name: 'logo.png',
  type: 'image/png',
  data: Buffer.from(text).toString('base64'),
})
const fonts = (...families: string[]): StoredBranding => ({
  cssVars: {
    theme: Object.fromEntries(families.map((f, i) => [`font-${['sans', 'mono', 'serif'][i]}`, `'${f}', sans-serif`])),
  },
})

describe('org branding service', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    await insertTestUsers(db, { id: adminId, name: 'Admin', email: 'branding-admin@example.com', emailVerified: true })
  })

  afterEach(async () => {
    await cleanup()
  })

  const save = (branding: Record<string, unknown> = {}, logo: SaveBrandingRequest['logo'] = {}) =>
    saveOrgBranding(db, { branding, logo }, adminId)
  const events = () => db.select().from(auditEvent).where(eq(auditEvent.action, 'org_branding.updated'))
  const row = async () => (await db.select().from(orgBranding))[0]
  const issuesOf = async (promise: Promise<unknown>) => {
    const error = (await promise.then(
      () => undefined,
      (e: unknown) => e,
    )) as { status?: string; body?: { code?: string; issues?: string[] } } | undefined
    expect(error?.status).toBe('UNPROCESSABLE_ENTITY')
    expect(error?.body?.code).toBe('BRANDING_INVALID')
    return error?.body?.issues ?? []
  }

  it('reads empty branding without a row', async () => {
    expect(await getOrgBranding(db)).toEqual({ branding: {}, fontStatus: {} })
  })

  it('upserts the branding and records one event with from and to', async () => {
    const first = await save({ appName: 'Acme' })
    expect(first.branding).toEqual({ appName: 'Acme' })
    const second = await save({ appName: 'Acme Corp' })
    expect(second.branding).toEqual({ appName: 'Acme Corp' })
    expect(await getOrgBranding(db)).toEqual(second)
    expect(await db.select().from(orgBranding)).toHaveLength(1)
    expect((await row()).updatedBy).toBe(adminId)

    const recorded = await events()
    expect(recorded).toHaveLength(2)
    expect(recorded.map((event) => event.changes)).toContainEqual({
      value: { from: { appName: 'Acme' }, to: { appName: 'Acme Corp' } },
    })
    expect(recorded[0]).toMatchObject({ outcome: 'success', actorId: adminId, targetType: 'org_branding' })
    expect(recorded[0].targetId).toBe(getCurrentOrganizationId())
  })

  it('records nothing for a save that changes nothing', async () => {
    await save({ appName: 'Acme' })
    await save({ appName: 'Acme' })
    expect(await events()).toHaveLength(1)
  })

  it('refuses an invalid color, link and app name with every issue by path', async () => {
    const issues = await issuesOf(
      save({
        appName: '',
        links: { privacyPolicy: 'javascript:alert(1)' },
        cssVars: { light: { primary: 'not a color' } },
      }),
    )
    expect(issues).toHaveLength(3)
    expect(issues.some((issue) => issue.startsWith('appName'))).toBe(true)
    expect(issues.some((issue) => issue.startsWith('links.'))).toBe(true)
    expect(issues.some((issue) => issue.startsWith('cssVars.light.primary'))).toBe(true)
    expect(await db.select().from(orgBranding)).toEqual([])
    expect(await events()).toEqual([])
  })

  it('refuses debugTranscriptRecipient and a logo inside branding', async () => {
    const issues = await issuesOf(
      save({ debugTranscriptRecipient: 'Evil', logo: { light: 'https://example.com/logo.png' } }),
    )
    expect(issues).toEqual(["debugTranscriptRecipient: can't be set here", "logo: can't be set here"])
  })

  it('stores a logo by content name and keeps its metadata, not its bytes, in the value and the event', async () => {
    const saved = await save({}, { light: png() })
    const logo = saved.branding.logo!
    expect(logo.light).toMatchObject({ name: 'logo.png', type: 'image/png', size: 'png-bytes'.length })
    expect(logo.light.file).toMatch(/^[a-f0-9]{32}\.png$/)
    expect(Object.keys((await row()).files)).toEqual([logo.light.file])
    const [event] = await events()
    expect(JSON.stringify(event.changes)).not.toContain(Buffer.from('png-bytes').toString('base64'))
  })

  it('refuses a wrong type, an oversized file, bad base64, an empty file, an unknown kept file and dark without light', async () => {
    expect(await issuesOf(save({}, { light: { ...png(), type: 'image/gif' } }))).toEqual([
      'logo.light: must be SVG, PNG, WebP or JPEG',
    ])
    const big = Buffer.alloc(brandingLogoMaxBytes + 1).toString('base64')
    expect(await issuesOf(save({}, { light: { ...png(), data: big } }))).toEqual([
      'logo.light: file must be 512 KB or smaller',
    ])
    expect(await issuesOf(save({}, { light: { ...png(), data: '%%%' } }))).toEqual([
      'logo.light: file is not valid base64',
    ])
    expect(await issuesOf(save({}, { light: { ...png(), data: '' } }))).toEqual(['logo.light: file is empty'])
    expect(await issuesOf(save({}, { light: { file: 'a'.repeat(32) + '.png' } }))).toEqual(['logo.light: unknown file'])
    expect(await issuesOf(save({}, { dark: png() }))).toEqual(['logo.dark: needs a light logo'])
    expect(await db.select().from(orgBranding)).toEqual([])
  })

  it('refuses a logo file name that is empty, too long or carries control or bidi characters', async () => {
    const message = 'logo.light: file name must be 1 to 255 characters, without control characters'
    for (const name of ['', 'a'.repeat(256), 'a\nb.png', 'a\u202Eb.png']) {
      expect(await issuesOf(save({}, { light: { ...png(), name } }))).toEqual([message])
    }
  })

  it('refuses a branding too large to serve on every config', async () => {
    expect(await issuesOf(save({ appName: 'x'.repeat(300 * 1024) }))).toEqual(['branding: must be 256 KB or smaller'])
  })

  it('refuses a branding whose members hide in the prototype, as a __proto__ body member does', async () => {
    const hidden = Object.create({ cssVars: { light: { primary: `rgb(0 0 0${' '.repeat(1024 * 1024)})` } } }) as Record<
      string,
      unknown
    >
    expect(await issuesOf(save(hidden))).toEqual(['branding: must be a plain JSON object'])
    expect(await row()).toBeUndefined()
  })

  it('refuses a color or font token longer than a real value could be', async () => {
    const issues = await issuesOf(
      save({
        cssVars: { light: { primary: `rgb(0 0 0${' '.repeat(1000)})` }, theme: { 'font-sans': 'a'.repeat(300) } },
      }),
    )
    expect(issues).toHaveLength(2)
  })

  it('does not read a font status from Object.prototype for a family named constructor or __proto__', async () => {
    for (const family of ['constructor', '__proto__']) {
      await save({})
      const saved = await save({ cssVars: { theme: { 'font-sans': family } } })
      expect(saved.fontStatus).toEqual({ [family]: 'pending' })
    }
  })

  it('accepts a logo of exactly the size limit', async () => {
    const data = Buffer.alloc(brandingLogoMaxBytes).toString('base64')
    const saved = await save({}, { light: { ...png(), data } })
    expect(saved.branding.logo?.light.size).toBe(brandingLogoMaxBytes)
  })

  it('keeps a stored file, and deletes one nothing references any more', async () => {
    const first = await save({}, { light: png('one'), dark: png('two') })
    const { light, dark } = first.branding.logo!
    const kept = await save({}, { light: { file: light.file } })
    expect(kept.branding.logo).toEqual({ light })
    expect(Object.keys((await row()).files)).toEqual([light.file])

    const replaced = await save({}, { light: png('three') })
    expect(Object.keys((await row()).files)).toEqual([replaced.branding.logo!.light.file])
    expect(replaced.branding.logo!.light.file).not.toBe(light.file)
    expect(dark!.file).not.toBe(light.file)
  })

  it('Reset all keeps the row with an empty branding and drops its files', async () => {
    await save({ appName: 'Acme' }, { light: png() })
    const reset = await save({}, {})
    expect(reset).toEqual({ branding: {}, fontStatus: {} })
    const stored = await row()
    expect(stored.value).toEqual({})
    expect(stored.files).toEqual({})
    expect(await events()).toHaveLength(2)
  })

  it('queues new font families as pending, keeps finished ones and drops removed ones', async () => {
    const saved = await save(fonts('DM Sans'))
    expect(saved.fontStatus).toEqual({ 'DM Sans': 'pending' })

    const face = {
      family: 'DM Sans',
      style: 'normal',
      weight: '400',
      unicodeRange: 'U+0000-00FF',
      file: 'a'.repeat(32) + '.woff2',
    } as const
    await db
      .update(orgBranding)
      .set({
        fontFaces: [face],
        fontStatus: {},
        files: { [face.file]: { type: 'font/woff2', data: 'AA==' } },
      })
      .where(eq(orgBranding.orgId, getCurrentOrganizationId()))

    const added = await save(fonts('DM Sans', 'Fira Code'))
    expect(added.fontStatus).toEqual({ 'Fira Code': 'pending' })
    expect((await row()).fontFaces).toEqual([face])
    expect(Object.keys((await row()).files)).toEqual([face.file])

    const removed = await save(fonts('Fira Code'))
    expect(removed.fontStatus).toEqual({ 'Fira Code': 'pending' })
    expect((await row()).fontFaces).toEqual([])
    expect((await row()).files).toEqual({})
  })

  it('re-queues a failed family that is still wanted, and leaves a retrying one', async () => {
    await save(fonts('DM Sans', 'Fira Code'))
    await db
      .update(orgBranding)
      .set({ fontStatus: { 'DM Sans': 'failed', 'Fira Code': 'retrying' } })
      .where(eq(orgBranding.orgId, getCurrentOrganizationId()))
    const saved = await save(fonts('DM Sans', 'Fira Code'))
    expect(saved.fontStatus).toEqual({ 'DM Sans': 'pending', 'Fira Code': 'retrying' })
  })
})
