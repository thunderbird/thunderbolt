/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { NothingToCompactError } from '../../../shared/agent-core/compaction-errors.ts'
import type { CompactionCheckpoint } from '../../../shared/agent-core/compaction.ts'
import { compactionCancelledText, compactionResultText, settleCompaction } from './compaction-text.ts'

const checkpoint: CompactionCheckpoint = {
  version: 1,
  summary: 'Summary',
  tokensBefore: 142_300,
  contextTokens: 18_900,
  retainedTail: [],
}

describe('compactionResultText', () => {
  test('reports the estimated context size before and after a manual compaction', () => {
    expect(compactionResultText(checkpoint)).toBe('Compacted conversation: ~142.3K → ~18.9K tokens')
  })
})

describe('settleCompaction', () => {
  test('reports a finished compaction with its result text', async () => {
    expect(await settleCompaction(Promise.resolve(checkpoint))).toEqual({
      kind: 'compacted',
      text: compactionResultText(checkpoint),
    })
  })

  test('treats a null result as a clean cancel', async () => {
    expect(await settleCompaction(Promise.resolve(null))).toEqual({ kind: 'cancelled', text: compactionCancelledText })
  })

  test('answers a chat with nothing to compact instead of failing', async () => {
    expect(await settleCompaction(Promise.reject(new NothingToCompactError()))).toEqual({
      kind: 'nothingToCompact',
      text: 'Nothing to compact yet',
    })
  })

  test('propagates any other failure', async () => {
    await expect(settleCompaction(Promise.reject(new Error('provider down')))).rejects.toThrow('provider down')
  })
})
