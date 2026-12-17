/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgBranding } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { fakeFetch, recordingLogger, type FakeRoute } from '@/test-utils/branding'
import { createTestDb } from '@/test-utils/db'
import type { FontDownloadStatus, StoredBranding } from '@shared/admin-api'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { PermanentDownloadError } from './download'
import { downloadPendingFonts } from './font-downloads'

const dmSansCss = `/* latin */
@font-face {
  font-family: 'DM Sans';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/dmsans/latin.woff2) format('woff2');
  unicode-range: U+0000-00FF;
}
`

const google: FakeRoute = (url) => (url.hostname === 'fonts.googleapis.com' ? new Response(dmSansCss) : undefined)
const gstatic: FakeRoute = (url) =>
  url.hostname === 'fonts.gstatic.com' ? new Response(new TextEncoder().encode(url.pathname)) : undefined
const googleDown: FakeRoute = (url) =>
  url.hostname === 'fonts.googleapis.com' ? new Response('', { status: 503 }) : undefined

const stylesheetFor = (...families: string[]): StoredBranding => ({
  cssVars: {
    theme: Object.fromEntries(
      families.map((family, i) => [`font-${['sans', 'mono', 'serif'][i]}`, `'${family}', sans-serif`]),
    ),
  },
})

describe('downloadPendingFonts', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    await cleanup()
  })

  const seed = (value: StoredBranding, fontStatus: Record<string, FontDownloadStatus>) =>
    db.insert(orgBranding).values({ orgId: getCurrentOrganizationId(), value, fontStatus })
  const row = async () => (await db.select().from(orgBranding))[0]

  it('writes the faces and files and clears the status', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const { fetchFn } = fakeFetch(google, gstatic)

    await downloadPendingFonts(db, { fetchFn, logger: recordingLogger() })

    const stored = await row()
    expect(stored.fontStatus).toEqual({})
    expect(stored.fontFaces).toHaveLength(1)
    expect(stored.fontFaces[0]).toMatchObject({ family: 'DM Sans', weight: '100 900' })
    expect(Object.keys(stored.files)).toEqual([stored.fontFaces[0].file])
    expect(Buffer.from(stored.files[stored.fontFaces[0].file].data, 'base64').toString()).toBe('/s/dmsans/latin.woff2')
  })

  it('clears the status without faces for a family Google does not host', async () => {
    await seed(stylesheetFor('Georgia'), { Georgia: 'pending' })

    await downloadPendingFonts(db, { fetchFn: fakeFetch().fetchFn, logger: recordingLogger() })

    const stored = await row()
    expect(stored.fontStatus).toEqual({})
    expect(stored.fontFaces).toEqual([])
  })

  it('marks a retryable failure retrying and succeeds when the scheduled retry runs', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const retries: Array<{ retry: () => Promise<void>; delayMs: number }> = []
    const online = { value: false }
    const fetchFn = (url: string) => fakeFetch(online.value ? google : googleDown, gstatic).fetchFn(url)

    await downloadPendingFonts(db, {
      fetchFn,
      logger: recordingLogger(),
      schedule: (retry, delayMs) => retries.push({ retry, delayMs }),
    })

    expect((await row()).fontStatus).toEqual({ 'DM Sans': 'retrying' })
    expect(retries.map(({ delayMs }) => delayMs)).toEqual([30_000])

    online.value = true
    await retries[0].retry()

    const stored = await row()
    expect(stored.fontStatus).toEqual({})
    expect(stored.fontFaces).toHaveLength(1)
  })

  it('marks a permanent failure failed and does not retry it', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const retries: unknown[] = []
    const logger = recordingLogger()
    const fetchFn = async (): Promise<Response> => {
      throw new PermanentDownloadError('refused')
    }

    await downloadPendingFonts(db, { fetchFn, logger, schedule: (retry) => retries.push(retry) })

    expect((await row()).fontStatus).toEqual({ 'DM Sans': 'failed' })
    expect(retries).toEqual([])
    expect(logger.entries.map((entry) => entry.level)).toEqual(['error'])
  })

  it('leaves a retrying family to its own retry chain unless resuming at boot', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'retrying' })
    const { fetchFn } = fakeFetch(google, gstatic)

    await downloadPendingFonts(db, { fetchFn, logger: recordingLogger() })
    expect((await row()).fontStatus).toEqual({ 'DM Sans': 'retrying' })

    await downloadPendingFonts(db, { fetchFn, logger: recordingLogger() }, true)
    expect((await row()).fontStatus).toEqual({})
  })

  it('resumes an orphaned retrying family on refresh without doubling a chain this process owns', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const retries: Array<() => Promise<void>> = []
    const owner = {
      fetchFn: fakeFetch(googleDown).fetchFn,
      logger: recordingLogger(),
      schedule: (retry: () => Promise<void>) => retries.push(retry),
    }
    await downloadPendingFonts(db, owner, true)
    expect(retries).toHaveLength(1)

    // The owner's refresh finds its own chain and leaves it alone.
    await downloadPendingFonts(db, owner, true)
    expect(retries).toHaveLength(1)

    // A surviving replica with no chain for the family picks it up.
    await downloadPendingFonts(db, { fetchFn: fakeFetch(google, gstatic).fetchFn, logger: recordingLogger() }, true)
    expect((await row()).fontStatus).toEqual({})
  })

  it('does not rewrite a retrying status that has not changed', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'retrying' })
    const before = (await row()).updatedAt
    const { fetchFn } = fakeFetch(googleDown)

    await downloadPendingFonts(db, { fetchFn, logger: recordingLogger(), schedule: () => {} }, true)

    expect((await row()).updatedAt).toEqual(before)
  })

  it('discards the result of a family that was removed while it downloaded', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const fetchFn = async (url: string) => {
      const response = await fakeFetch(google, gstatic).fetchFn(url)
      // The admin saves a theme without the font mid-download.
      await db
        .update(orgBranding)
        .set({ value: {}, fontStatus: {} })
        .where(eq(orgBranding.orgId, getCurrentOrganizationId()))
      return response
    }

    await downloadPendingFonts(db, { fetchFn, logger: recordingLogger() })

    const stored = await row()
    expect(stored.fontFaces).toEqual([])
    expect(stored.files).toEqual({})
    expect(stored.fontStatus).toEqual({})
  })

  it('schedules another attempt when storing a result fails', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const retries: Array<() => Promise<void>> = []
    const logger = recordingLogger()
    let failNext = true
    const flaky = new Proxy(db, {
      get: (target, key, receiver) => {
        if (key === 'transaction' && failNext) {
          failNext = false
          return () => Promise.reject(new Error('connection lost'))
        }
        return Reflect.get(target, key, receiver)
      },
    })

    await downloadPendingFonts(flaky, {
      fetchFn: fakeFetch(google, gstatic).fetchFn,
      logger,
      schedule: (retry) => retries.push(retry),
    })

    expect(logger.entries.filter((entry) => entry.level === 'error')).toHaveLength(1)
    expect((await row()).fontStatus).toEqual({ 'DM Sans': 'pending' })
    expect(retries).toHaveLength(1)

    await retries[0]()

    expect((await row()).fontStatus).toEqual({})
  })

  it('never rejects when the queued families cannot be read, and starts again later', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const logger = recordingLogger()
    const retries: Array<{ retry: () => Promise<void>; delayMs: number }> = []
    let failNext = true
    const flaky = new Proxy(db, {
      get: (target, key, receiver) => {
        if (key === 'select' && failNext) {
          failNext = false
          throw new Error('connection lost')
        }
        return Reflect.get(target, key, receiver)
      },
    })

    await downloadPendingFonts(flaky, {
      fetchFn: fakeFetch(google, gstatic).fetchFn,
      logger,
      schedule: (retry, delayMs) => retries.push({ retry, delayMs }),
    })

    expect(logger.entries.filter((entry) => entry.level === 'error')).toHaveLength(1)
    expect(retries.map(({ delayMs }) => delayMs)).toEqual([30_000])

    await retries[0].retry()

    expect((await row()).fontStatus).toEqual({})
  })

  it('shares one retry across repeated failed queue reads', async () => {
    const retries: Array<() => Promise<void>> = []
    const broken = new Proxy(db, {
      get: (target, key, receiver) => {
        if (key === 'select') {
          throw new Error('connection lost')
        }
        return Reflect.get(target, key, receiver)
      },
    })
    const options = {
      fetchFn: fakeFetch(google, gstatic).fetchFn,
      logger: recordingLogger(),
      schedule: (retry: () => Promise<void>) => void retries.push(retry),
    }

    await downloadPendingFonts(broken, options, true)
    await downloadPendingFonts(broken, options, true)
    await downloadPendingFonts(broken, options, true)

    expect(retries).toHaveLength(1)

    await retries[0]()

    expect(retries).toHaveLength(2)
  })

  it('keeps one retry chain when the retrying status cannot be stored', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const retries: Array<() => Promise<void>> = []
    let failNext = true
    const flaky = new Proxy(db, {
      get: (target, key, receiver) => {
        if (key === 'transaction' && failNext) {
          failNext = false
          return () => Promise.reject(new Error('connection lost'))
        }
        return Reflect.get(target, key, receiver)
      },
    })

    await downloadPendingFonts(flaky, {
      fetchFn: fakeFetch(googleDown, gstatic).fetchFn,
      logger: recordingLogger(),
      schedule: (retry) => retries.push(retry),
    })

    expect(retries).toHaveLength(1)
    expect((await row()).fontStatus).toEqual({ 'DM Sans': 'pending' })
  })

  it('backs off 30s, 1m, 2m, ... and caps the wait at 15 minutes', async () => {
    await seed(stylesheetFor('DM Sans'), { 'DM Sans': 'pending' })
    const delays: number[] = []
    const pending: Array<() => Promise<void>> = []
    const schedule = (retry: () => Promise<void>, delayMs: number) => {
      delays.push(delayMs)
      pending.push(retry)
    }

    await downloadPendingFonts(db, {
      fetchFn: fakeFetch(googleDown, gstatic).fetchFn,
      logger: recordingLogger(),
      schedule,
    })
    for (let i = 0; i < 8; i++) {
      await pending[i]()
    }

    expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000, 900_000])
  })

  it('skips families that are not queued', async () => {
    await seed(stylesheetFor('DM Sans'), {})
    const { fetchFn, requests } = fakeFetch(google, gstatic)

    await downloadPendingFonts(db, { fetchFn, logger: recordingLogger() })

    expect(requests).toEqual([])
  })
})
