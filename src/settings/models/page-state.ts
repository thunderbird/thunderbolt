/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The open item page. It lives in the URL (see `model-paths.ts`), not in this reducer. */
export type ModelPanel = { kind: 'add' } | { kind: 'detail' | 'edit'; modelId: string } | null

export type ModelsPageState = {
  deleteConfirmId: string | null
  /** User-facing message from the most recent failed DAL mutation. */
  mutationError: string | null
}

export type ModelsPageAction =
  | { type: 'DELETE_REQUESTED'; modelId: string }
  | { type: 'DELETE_DISMISSED' }
  | { type: 'DELETE_COMPLETED'; modelId: string }
  | { type: 'MUTATION_FAILED'; error: string; expectedDeleteId?: string }
  | { type: 'MUTATION_STARTED' }

export const initialModelsPageState: ModelsPageState = {
  deleteConfirmId: null,
  mutationError: null,
}

/** Reducer for the Models page's delete confirmation and mutation error. */
export const modelsPageReducer = (state: ModelsPageState, action: ModelsPageAction): ModelsPageState => {
  switch (action.type) {
    case 'DELETE_REQUESTED':
      return { ...state, deleteConfirmId: action.modelId, mutationError: null }
    case 'DELETE_COMPLETED':
      return state.deleteConfirmId === action.modelId ? { ...state, deleteConfirmId: null, mutationError: null } : state
    case 'DELETE_DISMISSED':
      return { ...state, deleteConfirmId: null, mutationError: null }
    case 'MUTATION_FAILED':
      if (action.expectedDeleteId !== undefined && state.deleteConfirmId !== action.expectedDeleteId) {
        return state
      }
      return { ...state, mutationError: action.error }
    case 'MUTATION_STARTED':
      return { ...state, mutationError: null }
  }
}
