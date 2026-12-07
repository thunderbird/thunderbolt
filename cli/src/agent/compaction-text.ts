/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Plain-text outcomes of a `/compact`, shared by the terminal front ends (which
 * style them) and the ACP server (which sends them as-is). The CLI is
 * English-only, so the token counts are formatted for `en`.
 */

import type { CompactionCheckpoint } from '../../../shared/agent-core/compaction.ts'

const tokenCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

/** Result of a `/compact` the user asked for, with the estimated context size before and after. */
export const compactionResultText = (
  checkpoint: Pick<CompactionCheckpoint, 'tokensBefore' | 'contextTokens'>,
): string =>
  `Compacted conversation: ~${tokenCount.format(checkpoint.tokensBefore)} → ~${tokenCount.format(checkpoint.contextTokens)} tokens`

/** A `/compact` cancelled before it finished. */
export const compactionCancelledText = 'Compaction cancelled — conversation unchanged'
