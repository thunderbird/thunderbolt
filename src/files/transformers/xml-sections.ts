/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Each opener, its close, and how far into the opener the close may start. An instruction's close can share its `?`,
// so mammoth's parser reads `<?>` as text.
const sections = [
  ['<!--', '-->', 4],
  ['<![CDATA[', ']]>', 9],
  ['<?', '?>', 1],
] as const

/**
 * Where the comment, CDATA section or processing instruction that starts at `at` ends: past its close, -1 when it
 * never closes, or `undefined` when none starts there. Nothing inside one is markup, so a scan skips it whole.
 */
export const endOfSection = (xml: string, at: number) => {
  const section = sections.find(([open]) => xml.startsWith(open, at))
  if (!section) {
    return undefined
  }
  const [, close, closeFrom] = section
  const end = xml.indexOf(close, at + closeFrom)
  return end === -1 ? -1 : end + close.length
}
