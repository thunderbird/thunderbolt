/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { StoredBranding } from '@shared/admin-api'
import type { BrandingFontFace } from '@shared/branding'
import type { BrandingFile } from './download'

/** A branding file as `org_branding.files` keeps it: base64 bytes under the content name. */
export type StoredFiles = Record<string, { type: string; data: string }>

/**
 * Encode downloaded files for the `files` column.
 *
 * @param files - Files from a download.
 */
export const encodeFiles = (files: BrandingFile[]): StoredFiles =>
  Object.fromEntries(
    files.map((file) => [file.name, { type: file.type, data: Buffer.from(file.bytes).toString('base64') }]),
  )

/**
 * Keep only the files the branding still references (its logos and font faces), so
 * garbage collection is a filter applied on every write.
 *
 * @param files - Every stored file.
 * @param value - The stored branding, for its logos.
 * @param fontFaces - The stored font faces.
 */
export const pruneFiles = (files: StoredFiles, value: StoredBranding, fontFaces: BrandingFontFace[]): StoredFiles => {
  const referenced = new Set([
    ...(value.logo ? [value.logo.light.file, ...(value.logo.dark ? [value.logo.dark.file] : [])] : []),
    ...fontFaces.map((face) => face.file),
  ])
  return Object.fromEntries(Object.entries(files).filter(([name]) => referenced.has(name)))
}
