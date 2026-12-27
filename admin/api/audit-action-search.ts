/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { I18n } from '@lingui/core'
import { foldForMatch } from '@/search/fold'
import { auditActions, type AuditAction } from '@shared/admin-api'
import { auditActionLabels } from './audit-action-labels'

/** Case- and accent-folded words; anything but a letter, digit or mark separates them, so `auth.sign_in` is three. */
const wordsOf = (text: string) =>
  foldForMatch(text)
    .folded.split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter(Boolean)

/** Whether each query word begins some word of `text`. */
const matchesWords = (queryWords: string[], text: string) => {
  const words = wordsOf(text)
  return queryWords.every((queryWord) => words.some((word) => word.startsWith(queryWord)))
}

/**
 * The audit actions a search finds by name: each word of `query` begins a word of the action's label, as
 * this locale shows it, or of its code. Case and accents don't count, so "sign in" finds "Signed in"
 * (`auth.sign_in`), and so does "auth.sign".
 */
export const matchAuditActions = (i18n: I18n, query: string): AuditAction[] => {
  const queryWords = wordsOf(query)
  if (queryWords.length === 0) {
    return []
  }
  return auditActions.filter(
    (action) => matchesWords(queryWords, i18n._(auditActionLabels[action])) || matchesWords(queryWords, action),
  )
}
