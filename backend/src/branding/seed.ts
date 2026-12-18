/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { orgBranding } from '@/db/schema'
import type { Settings } from '@/config/settings'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { getSafeLogMessage } from '@/middleware/error-handling'
import type { FontDownloadStatus, StoredBranding, StoredLogo } from '@shared/admin-api'
import { eq } from 'drizzle-orm'
import { isRetryable, type BrandingFetch, type BrandingLogger } from './download'
import { familiesToLoad } from './fonts'
import { downloadLogo } from './logo'
import { encodeFiles } from './stored-files'

/** The last path segment of a logo URL, shown as the file name in the dashboard. */
const urlBasename = (url: string) => new URL(url).pathname.split('/').filter(Boolean).pop() ?? 'logo'

/** Downloads a logo to store with the branding. */
const downloadStoredLogo = async (url: string, fetchFn: BrandingFetch) => {
  const { logo, file } = await downloadLogo(url, fetchFn)
  const stored: StoredLogo = { ...logo, name: urlBasename(url), size: file.bytes.byteLength }
  return { stored, file }
}

/**
 * Copy `BRANDING` into the org's branding row once, so the dashboard owns it from then on. Does
 * nothing when the row exists (warning if `BRANDING` still carries branding that is now ignored)
 * or when `BRANDING` has nothing but the transcript recipient, which stays in the environment.
 * Logos are downloaded once and stored; fonts are queued as `pending` for `downloadPendingFonts`.
 * A logo that fails permanently is skipped with an error, and the dark one needs the light one.
 * A logo that fails for a transient reason seeds nothing, so the next boot tries again.
 * The insert ignores a conflict, so of several replicas booting together only one seeds.
 *
 * @param database - The database holding `org_branding`.
 * @param settings - The settings carrying the validated `BRANDING`.
 * @param options - The SSRF-safe fetch for the logos and a logger.
 */
export const seedOrgBranding = async (
  database: typeof DbType,
  settings: Pick<Settings, 'branding'>,
  options: { fetchFn: BrandingFetch; logger: BrandingLogger },
): Promise<void> => {
  const { fetchFn, logger } = options
  const { debugTranscriptRecipient: _recipient, logo: logoUrls, ...operator } = settings.branding ?? {}
  if (Object.keys(operator).length === 0 && !logoUrls) {
    return
  }
  const orgId = getCurrentOrganizationId()
  const [existing] = await database
    .select({ orgId: orgBranding.orgId })
    .from(orgBranding)
    .where(eq(orgBranding.orgId, orgId))
  if (existing) {
    logger.warn({}, 'BRANDING is ignored now that branding is stored; edit it in Admin → Branding')
    return
  }

  const downloads = await Promise.all(
    (['light', 'dark'] as const).map(async (mode) => {
      const url = logoUrls?.[mode]
      if (!url) {
        return undefined
      }
      try {
        return await downloadStoredLogo(url, fetchFn)
      } catch (error) {
        if (isRetryable(error)) {
          return 'retry' as const
        }
        logger.error(
          { logo: mode, error: getSafeLogMessage(error) },
          'Branding logo could not be downloaded; seeding without it. Upload it in Admin → Branding',
        )
        return undefined
      }
    }),
  )
  if (downloads.includes('retry')) {
    logger.warn({}, 'Branding logo could not be downloaded right now; seeding on the next boot')
    return
  }
  const [light, dark] = downloads.map((download) => (download === 'retry' ? undefined : download))
  if (dark && !light) {
    logger.warn({}, 'Branding dark logo dropped: it needs a light logo, which could not be downloaded')
  }
  const value: StoredBranding = {
    ...operator,
    ...(light && { logo: { light: light.stored, ...(dark && { dark: dark.stored }) } }),
  }
  const fontStatus: Record<string, FontDownloadStatus> = Object.fromEntries(
    familiesToLoad(operator).map((family) => [family, 'pending']),
  )
  const files = encodeFiles(light ? [light.file, ...(dark ? [dark.file] : [])] : [])

  const inserted = await database
    .insert(orgBranding)
    .values({ orgId, value, fontStatus, files })
    .onConflictDoNothing()
    .returning()
  if (inserted.length === 0) {
    return
  }
  logger.info({ fonts: Object.keys(fontStatus), logo: Boolean(light) }, 'Branding seeded from BRANDING')
}
