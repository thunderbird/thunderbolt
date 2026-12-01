/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** A run of text that is kept, removed from the old text, or added in the new. */
export type DiffSegment = { type: 'same' | 'removed' | 'added'; text: string }

/** Beyond this many token pairs the table is skipped and the whole text reads as replaced. */
const maxTablePairs = 4_000_000

/** Split into words and the whitespace between them, so joining the tokens restores the text. */
const tokenize = (text: string): string[] => text.match(/\s+|[^\s]+/g) ?? []

/** Append a token, merging into the previous segment of the same type. */
const push = (segments: DiffSegment[], type: DiffSegment['type'], text: string) => {
  const last = segments.at(-1)
  if (last?.type === type) {
    last.text += text
    return
  }
  segments.push({ type, text })
}

/**
 * Word-level diff between two texts, from a longest-common-subsequence table.
 *
 * @param before - the old text
 * @param after - the new text
 * @returns ordered segments; joining `same` and `removed` restores `before`, `same` and `added` restores `after`
 */
export const diffWords = (before: string, after: string): DiffSegment[] => {
  const a = tokenize(before)
  const b = tokenize(after)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++
  }
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const segments: DiffSegment[] = []
  push(segments, 'same', a.slice(0, start).join(''))

  if (midA.length * midB.length > maxTablePairs) {
    push(segments, 'removed', midA.join(''))
    push(segments, 'added', midB.join(''))
  } else {
    // lcs[i][j] = length of the common subsequence of midA[i..] and midB[j..]
    const lcs = Array.from({ length: midA.length + 1 }, () => new Array<number>(midB.length + 1).fill(0))
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        lcs[i]![j] = midA[i] === midB[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        push(segments, 'same', midA[i]!)
        i++
        j++
      } else if (j >= midB.length || (i < midA.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
        push(segments, 'removed', midA[i]!)
        i++
      } else {
        push(segments, 'added', midB[j]!)
        j++
      }
    }
  }

  push(segments, 'same', a.slice(endA).join(''))
  return segments.filter(({ text }) => text.length > 0)
}
