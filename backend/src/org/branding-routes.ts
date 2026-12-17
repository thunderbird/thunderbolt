/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import { downloadPendingFonts } from '@/branding/font-downloads'
import { createQuietRefresh, type BrandingDeps } from '@/branding/start'
import type { db as DbType } from '@/db/client'
import { brandingLogoMaxBytes } from '@shared/branding'
import { createAdminRoutes } from '@/identity/admin-macro'
import { t } from 'elysia'
import { getOrgBranding, maxLogoNameLength, saveOrgBranding } from './branding'

// The outer shape only; `parseBranding` is the strict validator.
const logoInput = t.Union([
  t.Object({ file: t.String({ maxLength: maxLogoNameLength }) }, { additionalProperties: false }),
  t.Object(
    {
      name: t.String({ maxLength: maxLogoNameLength }),
      // Longer than any logo MIME type; `resolveUpload` checks the value.
      type: t.String({ maxLength: 100 }),
      // Base64 of the largest logo, with room for padding.
      data: t.String({ maxLength: Math.ceil(brandingLogoMaxBytes / 3) * 4 + 4 }),
    },
    { additionalProperties: false },
  ),
])

export const saveBrandingBodySchema = t.Object(
  {
    // Few top-level keys; `saveOrgBranding` bounds the size and parses the content.
    branding: t.Record(t.String({ maxLength: 100 }), t.Unknown(), { maxProperties: 20 }),
    logo: t.Object({ light: t.Optional(logoInput), dark: t.Optional(logoInput) }, { additionalProperties: false }),
  },
  { additionalProperties: false },
)

/** `GET` and `PUT /admin/branding`: the org's theme, which the dashboard edits and every instance serves. */
export const createOrgBrandingAdminRoutes = (auth: Auth, database: typeof DbType, deps: BrandingDeps) => {
  // A failed reload isn't the admin's problem: the refresh interval catches up.
  const refresh = createQuietRefresh(deps)
  return createAdminRoutes('org-branding-admin-routes', auth, database)
    .get('/admin/branding', () => getOrgBranding(database))
    .put(
      '/admin/branding',
      async ({ body, user }) => {
        const saved = await saveOrgBranding(database, body, user.id)
        await refresh()
        // Not awaited: a font download can take a while; the page polls `fontStatus`.
        void (async () => {
          await downloadPendingFonts(database, deps.fontDownloads)
          await refresh()
        })()
        return saved
      },
      { body: saveBrandingBodySchema },
    )
}
