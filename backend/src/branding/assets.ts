/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { orgBranding } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { StoredBranding } from '@shared/admin-api'
import type { BrandingFontFace, BrandingLogoManifest } from '@shared/branding'
import { eq } from 'drizzle-orm'
import { setCurrentBranding } from './current'
import type { BrandingFile } from './download'

type Database = typeof DbType

/** What `GET /config` reads: the stored branding, its font faces and its files, as this instance last loaded them. */
export type BrandingAssets = {
  /** The stored branding; undefined while there is none. */
  branding: () => StoredBranding | undefined
  /** Font faces resolved so far; undefined while none are. */
  fonts: () => BrandingFontFace[] | undefined
  /** The stored logos; undefined until a light one is stored. A missing dark one falls back to light. */
  logo: () => BrandingLogoManifest | undefined
  /** A stored file by its content-addressed name. */
  file: (name: string) => BrandingFile | undefined
  /** Reloads from the database when the row changed since the last load. Rejects if the database does. */
  refresh: () => Promise<void>
}

/** Serves nothing: what an app gets when nothing loads branding for it (tests, plain `createApp`). */
export const noBrandingAssets: BrandingAssets = {
  branding: () => undefined,
  fonts: () => undefined,
  logo: () => undefined,
  file: () => undefined,
  refresh: async () => {},
}

type Loaded = {
  updatedAt: number
  value: StoredBranding
  fontFaces: BrandingFontFace[]
  files: Map<string, BrandingFile>
}

/**
 * Serves the branding the dashboard stores in `org_branding`. Every instance reads the same row,
 * so they serve the same files; users' browsers only ever talk to this backend.
 *
 * `refresh` reads only `updated_at` and reloads the row and its files when it moved. It also
 * stores the process-wide snapshot (`currentBranding`) that emails and the SSO page read.
 *
 * @param database - The database holding `org_branding`.
 */
export const createBrandingAssets = (database: Database): BrandingAssets => {
  const state: { loaded?: Loaded } = {}

  const apply = (loaded: Loaded | undefined) => {
    state.loaded = loaded
    setCurrentBranding(loaded?.value)
  }

  const refresh = async () => {
    const orgId = getCurrentOrganizationId()
    const [head] = await database
      .select({ updatedAt: orgBranding.updatedAt })
      .from(orgBranding)
      .where(eq(orgBranding.orgId, orgId))
    if (!head) {
      apply(undefined)
      return
    }
    if (state.loaded?.updatedAt === head.updatedAt.getTime()) {
      return
    }
    const [row] = await database.select().from(orgBranding).where(eq(orgBranding.orgId, orgId))
    if (!row) {
      apply(undefined)
      return
    }
    const files = new Map(
      Object.entries(row.files).map(([name, { type, data }]): [string, BrandingFile] => [
        name,
        { name, type, bytes: new Uint8Array(Buffer.from(data, 'base64')) },
      ]),
    )
    apply({ updatedAt: row.updatedAt.getTime(), value: row.value, fontFaces: row.fontFaces, files })
  }

  return {
    branding: () => state.loaded?.value,
    fonts: () => (state.loaded?.fontFaces.length ? state.loaded.fontFaces : undefined),
    logo: () => {
      const logo = state.loaded?.value.logo
      if (!logo) {
        return undefined
      }
      return {
        light: { file: logo.light.file, type: logo.light.type },
        ...(logo.dark && { dark: { file: logo.dark.file, type: logo.dark.type } }),
      }
    },
    file: (name) => state.loaded?.files.get(name),
    refresh,
  }
}
