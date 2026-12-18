/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Up to two letters for an account avatar: the first letters of the first and last words of the
 * name, else the first letter of the email, else an empty string. Works per code point, so a name
 * that starts with an emoji or an astral character isn't split in half.
 */
export const accountInitials = (name: string | null | undefined, email: string | null | undefined): string => {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean)
  const firstLetter = (word: string) => Array.from(word)[0] ?? ''
  if (words.length > 0) {
    const letters =
      words.length > 1 ? firstLetter(words[0]) + firstLetter(words[words.length - 1]) : firstLetter(words[0])
    return letters.toLocaleUpperCase()
  }
  return firstLetter((email ?? '').trim()).toLocaleUpperCase()
}
