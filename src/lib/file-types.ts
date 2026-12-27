/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Types for the binary files the app accepts, by extension. Text and Office types come from `resolveTextMimeType`. */
const binaryTypes: ReadonlyMap<string, string> = new Map([
  ['pdf', 'application/pdf'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
])

/** The last segment of a `/`-separated path: `report.pdf` for `a/b/report.pdf`. */
export const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** A file name's extension, lowercased and without the dot, or `''` when it has none. A leading dot isn't one. */
export const fileExtension = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** The type a binary file's name implies (`image/png` for `photo.PNG`), or null for any other name. */
export const binaryMimeType = (name: string): string | null => binaryTypes.get(fileExtension(baseName(name))) ?? null
