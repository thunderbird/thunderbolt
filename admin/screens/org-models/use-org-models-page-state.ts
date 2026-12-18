/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useState } from 'react'
import type { OrgModel } from '@shared/org-models'
import { useResourcePageState } from '../../components/use-resource-page-state'
import { useAdminOrgModels } from './use-admin-org-models'

/** The selection id of the add-models panel. */
export const newOrgModelsId = 'new'

/** Whether a model matches a search, by its name, model id or connection. */
export const matchesOrgModel = (model: OrgModel, query: string) =>
  `${model.name} ${model.model} ${model.connectionName ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())

/**
 * The Models page: the list and its search, the open panel (`new` to add models, or a model's id)
 * and removing a model. The page state guards a draft before switching or closing.
 */
export const useOrgModelsPageState = () => {
  const page = useResourcePageState()
  const models = useAdminOrgModels()
  const [search, setSearch] = useState('')
  const matches = models.items.filter((model) => matchesOrgModel(model, search))
  const selected = models.items.find(({ id }) => id === page.selectedId)
  const removing = models.items.find(({ id }) => id === page.removeId)
  return {
    page,
    models,
    search,
    setSearch,
    matches,
    selected,
    isAdding: page.selectedId === newOrgModelsId,
    removingName: removing?.name ?? null,
    toggle: (id: string, enabled: boolean) => models.update.mutate({ id, patch: { enabled } }),
    remove: models.remove,
  }
}
