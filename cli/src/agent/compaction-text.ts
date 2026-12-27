/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Plain-text outcomes of a `/compact`, shared by the terminal front ends (which
 * style them) and the ACP server (which sends them as-is). The CLI is
 * English-only, so the token counts are formatted for `en`.
 */

import type { CompactionCheckpoint } from '../../../shared/agent-core/compaction.ts'
import { NothingToCompactError } from '../../../shared/agent-core/compaction-errors.ts'

const tokenCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

/** Result of a `/compact` the user asked for, with the estimated context size before and after. */
export const compactionResultText = (
  checkpoint: Pick<CompactionCheckpoint, 'tokensBefore' | 'contextTokens'>,
): string =>
  `Compacted conversation: ~${tokenCount.format(checkpoint.tokensBefore)} → ~${tokenCount.format(checkpoint.contextTokens)} tokens`

/** A `/compact` cancelled before it finished. */
export const compactionCancelledText = 'Compaction cancelled — conversation unchanged'

/** How a `/compact` ended, with the plain text to show for it. */
export type CompactionOutcome = {
  readonly kind: 'compacted' | 'cancelled' | 'nothingToCompact'
  readonly text: string
}

/**
 * Settle a `/compact`: its result, a cancellation (a clean cancel resolves null), or a neutral answer when there is
 * nothing to compact yet. Any other rejection is a real failure and propagates.
 * @param compaction the pending `harness.compact(...)` call
 * @returns the outcome and its plain text
 */
export const settleCompaction = async (compaction: Promise<CompactionCheckpoint | null>): Promise<CompactionOutcome> => {
  try {
    const checkpoint = await compaction
    return checkpoint
      ? { kind: 'compacted', text: compactionResultText(checkpoint) }
      : { kind: 'cancelled', text: compactionCancelledText }
  } catch (error) {
    if (error instanceof NothingToCompactError) return { kind: 'nothingToCompact', text: error.message }
    throw error
  }
}
