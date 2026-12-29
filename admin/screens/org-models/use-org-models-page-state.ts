/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import type { OrgModel } from '@shared/org-models'
import { useAdminOrgPolicies } from '../../api/use-admin-org-policies'
import { useResourcePageState } from '../../components/use-resource-page-state'
import { useAdminOrgModels } from './use-admin-org-models'

/** The selection id of the add-models panel. */
export const newOrgModelsId = 'new'

/** Whether a model matches a search, by its name, model id or connection. */
export const matchesOrgModel = (model: OrgModel, query: string) =>
  `${model.name} ${model.model} ${model.connectionName ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())

/**
 * The Models page: the list and its search, the open panel (`new` to add models, or a model's id)
 * and removing a model. The page state guards a draft before switching or closing. Turning the
 * default model off waits for a confirmation that names its replacement.
 */
export const useOrgModelsPageState = () => {
  const { t } = useLingui()
  const page = useResourcePageState()
  const models = useAdminOrgModels()
  const policies = useAdminOrgPolicies()
  const [turningOffId, setTurningOffId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const matches = models.items.filter((model) => matchesOrgModel(model, search))
  const selected = models.items.find(({ id }) => id === page.selectedId)
  const removing = models.items.find(({ id }) => id === page.removeId)
  const { pickedModelId, defaultModelId, fallbackModelId } = models
  const fallbackName = models.items.find(({ id }) => id === fallbackModelId)?.name ?? null
  const removeIsDefault = page.removeId !== null && page.removeId === defaultModelId
  const removeDescription = !removeIsDefault
    ? t`Members lose it on their next refresh.`
    : fallbackName
      ? t`Members lose it on their next refresh. ${fallbackName} becomes the default model for members.`
      : t`Members lose it on their next refresh. Members will have no model to use.`
  const updateModel = (id: string, enabled: boolean) => models.update.mutate({ id, patch: { enabled } })
  return {
    page,
    models,
    search,
    setSearch,
    matches,
    selected,
    isAdding: page.selectedId === newOrgModelsId,
    removingName: removing?.name ?? null,
    pickedModelId,
    defaultModelId,
    removeDescription,
    turnOffDescription: fallbackName
      ? t`${fallbackName} becomes the default model for members.`
      : t`Members will have no model to use.`,
    turningOffName: models.items.find(({ id }) => id === turningOffId)?.name ?? null,
    isTurningOff: turningOffId !== null,
    toggle: (id: string, enabled: boolean) => {
      if (!enabled && id === defaultModelId) {
        setTurningOffId(id)
        return
      }
      updateModel(id, enabled)
    },
    cancelTurnOff: () => setTurningOffId(null),
    confirmTurnOff: () => {
      setTurningOffId(null)
      if (!turningOffId) {
        return
      }
      updateModel(turningOffId, false)
    },
    setDefault: (id: string) => policies.update.mutate({ default_model_id: id }),
    defaultModelError: policies.update.error,
    remove: models.remove,
  }
}
