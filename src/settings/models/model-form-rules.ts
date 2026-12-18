/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { I18n } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { z } from 'zod'
import type { ComboboxItem } from '@/components/ui/combobox'
import type { AvailableModel } from './model-catalog'
import { getModelDisplayName } from './model-display-name'
import { customProviderLabel } from './model-presentation'

/*
 * The rules the model picker and edit form follow, with no state of their own: the member's hooks
 * and the org admin's both use them, so a fix reaches both.
 */

export type PickerState = {
  connectionId: string
  selected: string[]
  search: string
  manualId: string
  manual: boolean
}
/** A picker with no connection chosen. */
export const initialPickerState: PickerState = {
  connectionId: '',
  selected: [],
  search: '',
  manualId: '',
  manual: false,
}
type PickerAction =
  | { type: 'connection'; id: string }
  | { type: 'toggle'; id: string }
  | { type: 'search'; value: string }
  | { type: 'manual'; value: boolean }
  | { type: 'manualId'; value: string }
  | { type: 'reset' }

/** Keeps catalog selections scoped to the connection that supplied them. */
export const providerModelPickerReducer = (state: PickerState, action: PickerAction): PickerState => {
  switch (action.type) {
    case 'connection':
      return { ...initialPickerState, connectionId: action.id }
    case 'toggle':
      return {
        ...state,
        selected: state.selected.includes(action.id)
          ? state.selected.filter((id) => id !== action.id)
          : [...state.selected, action.id],
      }
    case 'search':
      return { ...state, search: action.value }
    case 'manual':
      return { ...state, manual: action.value }
    case 'manualId':
      return { ...state, manualId: action.value }
    case 'reset':
      return initialPickerState
  }
}

/** The model ids `connectionId` already has, among `models` (the member's rows, or the org's). */
export const existingModelIdsOn = (
  models: { providerConnectionId?: string | null; model: string }[],
  connectionId: string | undefined,
): Set<string> =>
  new Set(models.filter((model) => model.providerConnectionId === connectionId).map((model) => model.model))

/**
 * What the picker lists and would add, from its state and the connection's catalog: the catalog
 * rows matching the (deferred, normalized) `search`, and the selected or typed models not added yet.
 * Shared with the org admin's picker.
 */
export const pickProviderModels = ({
  picker,
  catalog,
  existingIds,
  search,
}: {
  picker: PickerState
  catalog: AvailableModel[]
  existingIds: Set<string>
  search: string
}) => {
  const manualId = picker.manualId.trim()
  const selectedModels: AvailableModel[] = picker.manual
    ? manualId && !existingIds.has(manualId)
      ? [{ id: manualId }]
      : []
    : catalog.filter((model) => picker.selected.includes(model.id) && !existingIds.has(model.id))
  return {
    visibleModels: catalog.filter((model) =>
      `${getModelDisplayName(model)} ${model.id}`.toLocaleLowerCase().includes(search),
    ),
    selectedModels,
  }
}

/** Whether the picker may add its selection: loaded, something to add, nothing pending, and a catalog that read. */
export const canAddProviderModels = ({
  canLoad,
  selectedCount,
  isPending,
  manual,
  catalog,
}: {
  canLoad: boolean
  selectedCount: number
  isPending: boolean
  manual: boolean
  catalog: { isFetching: boolean; isError: boolean }
}) => canLoad && selectedCount > 0 && !isPending && (manual || (!catalog.isFetching && !catalog.isError))

const nameRequired = msg`Name is required.`
const modelNameRequired = msg`Model name is required.`

/** The edit form's fields that every model has, with their messages. Shared with the org admin's form. */
export const modelFormFieldsSchema = (i18n: I18n) =>
  z.object({
    name: z
      .string()
      .trim()
      .min(1, { message: i18n._(nameRequired) }),
    model: z
      .string()
      .trim()
      .min(1, { message: i18n._(modelNameRequired) }),
    url: z.string().trim(),
    apiKey: z.string(),
    supportsTools: z.boolean(),
  })

/** The sentinel combobox entry that switches the form into free-text model entry.
 *  Shared by the add and edit forms so the `'custom'` id has one source. */
const customModelId = 'custom'

export const customModelItem = (i18n: I18n): ComboboxItem => ({ id: customModelId, label: i18n._(customProviderLabel) })

/** Whether a combobox choice is the `'custom'` entry, which switches the form to typing a model id. */
export const isCustomModelChoice = (id: string) => id === customModelId

/** Maps catalog entries to combobox items (name falls back to the raw id). */
export const catalogToComboboxItems = (models: AvailableModel[]): ComboboxItem[] =>
  models.map((candidate) => ({
    id: candidate.id,
    label: candidate.name || candidate.id,
    description: candidate.name ? candidate.id : undefined,
  }))

/**
 * The model combobox's items: the catalog, the saved model when the catalog lacks it, then "Custom".
 * Shared with the org admin's form.
 */
export const modelComboboxItems = (i18n: I18n, catalog: AvailableModel[], savedModelId: string): ComboboxItem[] => {
  const items = catalogToComboboxItems(catalog)
  const saved = items.some((item) => item.id === savedModelId) ? [] : [{ id: savedModelId, label: savedModelId }]
  return [...saved, ...items, customModelItem(i18n)]
}
