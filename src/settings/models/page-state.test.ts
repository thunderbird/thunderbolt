/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { initialModelsPageState, modelsPageReducer } from './page-state'

describe('modelsPageReducer', () => {
  it('clears a stale mutation error when the delete confirmation changes or a mutation starts', () => {
    const failed = modelsPageReducer(initialModelsPageState, { type: 'MUTATION_FAILED', error: 'Failed to add.' })
    expect(failed.mutationError).toBe('Failed to add.')

    expect(modelsPageReducer(failed, { type: 'DELETE_REQUESTED', modelId: 'model-1' }).mutationError).toBeNull()
    expect(modelsPageReducer(failed, { type: 'DELETE_DISMISSED' }).mutationError).toBeNull()
    expect(modelsPageReducer(failed, { type: 'MUTATION_STARTED' }).mutationError).toBeNull()
  })

  it('ignores a delete failure for a confirmation the user has already moved past', () => {
    const confirming = modelsPageReducer(initialModelsPageState, { type: 'DELETE_REQUESTED', modelId: 'model-2' })
    const stale = modelsPageReducer(confirming, {
      type: 'MUTATION_FAILED',
      error: 'Failed to delete.',
      expectedDeleteId: 'model-1',
    })
    expect(stale.mutationError).toBeNull()
  })
})
