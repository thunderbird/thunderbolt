/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgBranding } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { fakeFetch, imageResponse, recordingLogger, routeFor } from '@/test-utils/branding'
import { createTestDb } from '@/test-utils/db'
import { getSettings } from '@/config/settings'
import type { Branding } from '@shared/branding'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { seedOrgBranding } from './seed'

const lightUrl = 'https://acme.test/light.svg'
const darkUrl = 'https://acme.test/dark.png'

describe('seedOrgBranding', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    await cleanup()
  })

  const rows = () => db.select().from(orgBranding)
  const settingsWith = (branding?: Branding) => ({ ...getSettings(), branding })
  const run = (branding: Branding | undefined, fetchFn = fakeFetch().fetchFn) => {
    const logger = recordingLogger()
    return { logger, done: seedOrgBranding(db, settingsWith(branding), { fetchFn, logger }) }
  }
  const logoRoutes = () =>
    fakeFetch(
      routeFor(lightUrl, imageResponse('<svg>light</svg>', 'image/svg+xml')),
      routeFor(darkUrl, imageResponse('png-bytes', 'image/png')),
    )

  it('seeds the row with the logo bytes and name, and queues the fonts', async () => {
    const branding: Branding = {
      appName: 'Acme',
      logo: { light: lightUrl, dark: darkUrl },
      cssVars: { theme: { 'font-sans': "'DM Sans', sans-serif", 'font-mono': "'Fira Code', monospace" } },
    }
    const { done } = run(branding, logoRoutes().fetchFn)
    await done

    const [row] = await rows()
    expect(row.orgId).toBe(getCurrentOrganizationId())
    expect(row.value.appName).toBe('Acme')
    expect(row.value.logo?.light).toMatchObject({ name: 'light.svg', size: 16, type: 'image/svg+xml' })
    expect(row.value.logo?.dark).toMatchObject({ name: 'dark.png', size: 9, type: 'image/png' })
    expect(row.fontStatus).toEqual({ 'DM Sans': 'pending', 'Fira Code': 'pending' })
    expect(Object.keys(row.files).sort()).toEqual([row.value.logo!.light.file, row.value.logo!.dark!.file].sort())
    expect(Buffer.from(row.files[row.value.logo!.light.file].data, 'base64').toString()).toBe('<svg>light</svg>')
  })

  it('keeps the transcript recipient out of the stored value', async () => {
    await run({ appName: 'Acme', debugTranscriptRecipient: 'Acme' }).done

    expect((await rows())[0].value).toEqual({ appName: 'Acme' })
  })

  it('seeds without a logo when the light one fails, dropping the dark one too', async () => {
    const { fetchFn } = fakeFetch(routeFor(darkUrl, imageResponse('png-bytes', 'image/png')))
    const { logger, done } = run({ appName: 'Acme', logo: { light: lightUrl, dark: darkUrl } }, fetchFn)
    await done

    const [row] = await rows()
    expect(row.value).toEqual({ appName: 'Acme' })
    expect(row.files).toEqual({})
    expect(logger.entries.filter((entry) => entry.level === 'error')).toHaveLength(1)
    expect(logger.entries.filter((entry) => entry.level === 'warn')).toHaveLength(1)
  })

  it('seeds nothing when a logo fails for a transient reason, so the next boot tries again', async () => {
    const branding = { appName: 'Acme', logo: { light: lightUrl } }
    const down = fakeFetch(routeFor(lightUrl, () => new Response('', { status: 503 })))
    await run(branding, down.fetchFn).done

    expect(await rows()).toEqual([])

    await run(branding, logoRoutes().fetchFn).done

    const [row] = await rows()
    expect(row.value.logo?.light).toMatchObject({ name: 'light.svg' })
  })

  it('does nothing when BRANDING is unset or only names the transcript recipient', async () => {
    await run(undefined).done
    await run({ debugTranscriptRecipient: 'Acme' }).done

    expect(await rows()).toEqual([])
  })

  it('warns, and leaves the row alone, when one exists and BRANDING still carries branding', async () => {
    await run({ appName: 'First' }).done
    const { logger, done } = run({ appName: 'Second' })
    await done

    expect((await rows())[0].value.appName).toBe('First')
    expect(logger.entries.map((entry) => entry.level)).toEqual(['warn'])
  })

  it('does not warn when one exists and BRANDING only names the transcript recipient', async () => {
    await run({ appName: 'First' }).done
    const { logger, done } = run({ debugTranscriptRecipient: 'Acme' })
    await done

    expect(logger.entries).toEqual([])
  })

  it('leaves one row, with the winner files, when two seeds race', async () => {
    const first = run({ appName: 'One', logo: { light: lightUrl } }, logoRoutes().fetchFn)
    const second = run({ appName: 'Two', logo: { light: darkUrl } }, logoRoutes().fetchFn)
    await Promise.all([first.done, second.done])

    const all = await rows()
    expect(all).toHaveLength(1)
    expect(Object.keys(all[0].files)).toEqual([all[0].value.logo!.light.file])
    const seeded = [...first.logger.entries, ...second.logger.entries].filter((entry) =>
      entry.message.includes('seeded'),
    )
    expect(seeded).toHaveLength(1)
  })
})
