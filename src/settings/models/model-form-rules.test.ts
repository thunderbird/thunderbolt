/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { i18n } from '@lingui/core'
import { describe, expect, it } from 'bun:test'
import {
  canAddProviderModels,
  existingModelIdsOn,
  initialPickerState,
  isCustomModelChoice,
  modelComboboxItems,
  pickProviderModels,
} from './model-form-rules'

const catalog = [{ id: 'gpt-a', name: 'GPT A' }, { id: 'gpt-b' }]

describe('model form rules', () => {
  it('reads the model ids a connection already has', () => {
    const models = [
      { providerConnectionId: 'c1', model: 'gpt-a' },
      { providerConnectionId: 'c2', model: 'gpt-b' },
      { providerConnectionId: null, model: 'gpt-c' },
    ]
    expect([...existingModelIdsOn(models, 'c1')]).toEqual(['gpt-a'])
  })

  it('lists the catalog rows matching the search, and adds only selected or typed ones not added yet', () => {
    const existingIds = new Set(['gpt-a'])
    const picker = { ...initialPickerState, connectionId: 'c1', selected: ['gpt-a', 'gpt-b'] }
    expect(pickProviderModels({ picker, catalog, existingIds, search: 'gpt a' })).toEqual({
      visibleModels: [{ id: 'gpt-a', name: 'GPT A' }],
      selectedModels: [{ id: 'gpt-b' }],
    })
    const typed = { ...picker, manual: true, manualId: ' gpt-a ' }
    expect(pickProviderModels({ picker: typed, catalog, existingIds, search: '' }).selectedModels).toEqual([])
    expect(
      pickProviderModels({ picker: { ...typed, manualId: ' gpt-z ' }, catalog, existingIds, search: '' })
        .selectedModels,
    ).toEqual([{ id: 'gpt-z' }])
  })

  it('allows adding only with something to add and a catalog that read', () => {
    const ready = { canLoad: true, selectedCount: 1, isPending: false, manual: false }
    expect(canAddProviderModels({ ...ready, catalog: { isFetching: false, isError: false } })).toBe(true)
    expect(canAddProviderModels({ ...ready, catalog: { isFetching: false, isError: true } })).toBe(false)
    expect(canAddProviderModels({ ...ready, manual: true, catalog: { isFetching: false, isError: true } })).toBe(true)
    expect(canAddProviderModels({ ...ready, selectedCount: 0, catalog: { isFetching: false, isError: false } })).toBe(
      false,
    )
  })

  it('builds the model combobox with the saved model kept and Custom last', () => {
    const items = modelComboboxItems(i18n, catalog, 'gpt-old')
    expect(items.map((item) => item.id)).toEqual(['gpt-old', 'gpt-a', 'gpt-b', 'custom'])
    expect(modelComboboxItems(i18n, catalog, 'gpt-a').map((item) => item.id)).toEqual(['gpt-a', 'gpt-b', 'custom'])
    expect(isCustomModelChoice(items.at(-1)!.id)).toBe(true)
    expect(isCustomModelChoice('gpt-a')).toBe(false)
  })
})
