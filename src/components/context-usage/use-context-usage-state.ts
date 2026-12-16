/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useReducer, useTransition } from 'react'
import { NothingToCompactError } from '@shared/agent-core/compaction-errors'

/** How the last compaction attempt ended, when the menu should say so. */
type Outcome = 'failed' | 'nothingToCompact' | null

type State = { open: boolean; instructions: string; outcome: Outcome }
type Action =
  | { type: 'openChanged'; open: boolean }
  | { type: 'instructionsChanged'; value: string }
  | { type: 'compactionFailed' }
  | { type: 'compactionFoundNothing' }
  | { type: 'compactionStarted' }
  | { type: 'compactionSucceeded' }

const reducer = (state: State, action: Action): State => {
  switch (action.type) {
    case 'openChanged':
      return { ...state, open: action.open, outcome: null }
    case 'instructionsChanged':
      return { ...state, instructions: action.value }
    case 'compactionFailed':
      return { ...state, outcome: 'failed' }
    case 'compactionFoundNothing':
      return { ...state, outcome: 'nothingToCompact' }
    case 'compactionStarted':
      return { ...state, outcome: null }
    case 'compactionSucceeded':
      return { ...state, open: false, outcome: null }
  }
}

/** Keep prompt edits, retryable failures and "nothing to compact" answers local to the context menu. */
export const useContextUsageState = (
  onCompact?: (instructions?: string) => Promise<void>,
  supportsInstructions = true,
) => {
  const [state, dispatch] = useReducer(reducer, { open: false, instructions: '', outcome: null })
  const [pending, startTransition] = useTransition()
  const compact = () => {
    if (!onCompact || pending) {
      return
    }
    dispatch({ type: 'compactionStarted' })
    startTransition(async () => {
      try {
        await onCompact(supportsInstructions ? state.instructions.trim() || undefined : undefined)
        dispatch({ type: 'compactionSucceeded' })
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          return
        }
        if (error instanceof NothingToCompactError) {
          dispatch({ type: 'compactionFoundNothing' })
          return
        }
        console.error('Context compaction failed', error)
        dispatch({ type: 'compactionFailed' })
      }
    })
  }
  return {
    ...state,
    pending,
    compact,
    setOpen: (open: boolean) => dispatch({ type: 'openChanged', open }),
    setInstructions: (value: string) => dispatch({ type: 'instructionsChanged', value }),
  }
}
