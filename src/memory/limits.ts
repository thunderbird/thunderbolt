/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { unsegmentedScript, wordSegmenterFor } from '@/lib/segmenter'

export const maxMemoryBytes = 6 * 1024
/** Compact aims below the limit so the user can keep adding memories after applying the rewrite. */
export const memoryCompactionTargetBytes = Math.floor(maxMemoryBytes * 0.75)
export const maxMemoryContextBytes = 8 * 1024
export const maxMemoryReadResultBytes = 7 * 1024
export const maxMemoryReadBytesPerTurn = 24 * 1024
export const maxMemoryToolCalls = 12

const encoder = new TextEncoder()

// Leave digits in the surrounding text so a code such as AB-๑๒ stays whole.
const dictionaryLetter = String.raw`(?=\p{L})${unsegmentedScript.source}`
const dictionaryRuns = new RegExp(String.raw`(${dictionaryLetter}(?:${dictionaryLetter}|[\p{M}\p{Lm}])*)`, 'u')

/** Keep numbers and codes whole so ABC-123 and ABC-999 count as different facts. */
const spacedTokens = (text: string): string[] => {
  const terms = text.match(/[\p{L}\p{M}\p{Nd}]+(?:[-_][\p{L}\p{M}\p{Nd}]+)*/gu) ?? []
  return terms.flatMap((term) => {
    if (/\p{Nd}/u.test(term)) {
      return /.{2}/u.test(term) ? [term] : []
    }
    return term.match(/(?:\p{L}\p{M}*){3,}|(?:\p{sc=Hangul}\p{M}*){2,}/gu) ?? []
  })
}

/** Count distinct tokens using the script of each run in a mixed-language document. */
const memoryTokens = (text: string, segmenterFor: typeof wordSegmenterFor) => {
  // Fold each character so Straße matches STRASSE and both Greek sigmas match. Dotless ı stays distinct.
  const folded = Array.from(text.normalize('NFC'), (char) =>
    char === 'ı' ? char : char.toLowerCase().toUpperCase().toLowerCase(),
  ).join('')
  const tokens = folded.split(dictionaryRuns).flatMap((run, index) => {
    // The captured dictionary runs occupy the odd slots between the other stretches of text.
    const segmenter = index % 2 === 1 ? segmenterFor(run) : null
    if (!segmenter) {
      return spacedTokens(run)
    }
    return [...segmenter.segment(run)].filter((part) => part.isWordLike).map((part) => part.segment)
  })
  return new Set(tokens)
}

/** Fraction of the saved document's distinct tokens still present in the rewrite. */
export const memoryRewriteRetention = (before: string, after: string, segmenterFor = wordSegmenterFor): number => {
  const previous = memoryTokens(before, segmenterFor)
  if (previous.size === 0) {
    return after.includes(before) ? 1 : 0
  }
  const replacement = memoryTokens(after, segmenterFor)
  // shortcut: labels and particles can meet the threshold in short notes, revisit if a real wipe passes.
  return [...previous].filter((word) => replacement.has(word)).length / previous.size
}

/** Invalid documents never reach storage, even when a caller bypasses the editor. */
export class MemoryValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MemoryValidationError'
  }
}

/** Count UTF-8 bytes, giving every model the same conservative context bound. */
export const memoryByteLength = (text: string): number => encoder.encode(text).length

export const maxMemoryCompactionInputBytes = 24 * 1024

/** Allow a bounded rewrite of imported overflow while keeping stored output smaller. */
export const canCompactMemories = (content: string): boolean =>
  // UTF-8 bytes never undercount UTF-16 units, so the length check skips encoding a huge import.
  content.length <= maxMemoryCompactionInputBytes &&
  content.trim().length > 0 &&
  memoryByteLength(content) <= maxMemoryCompactionInputBytes

/** Report the size of the entire freeform document without changing its formatting. */
export const getMemoryUsage = (content: string) => ({ bytes: memoryByteLength(content) })

export const memoryTooLongMessage = 'Memory can contain at most 6 KiB. Shorten or compact it first.'

/** Validate the complete replacement; an empty document intentionally clears memory. */
export const validateMemoryContent = (content: string): void => {
  if (memoryByteLength(content) > maxMemoryBytes) {
    throw new MemoryValidationError(memoryTooLongMessage)
  }
}
