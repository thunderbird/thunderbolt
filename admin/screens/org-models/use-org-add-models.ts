/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useDeferredValue, useReducer } from 'react'
import type { AddProviderModelsState } from '@/settings/models/add-provider-models'
import type { AvailableModel } from '@/settings/models/model-catalog'
import { getModelDisplayName } from '@/settings/models/model-display-name'
import {
  canAddProviderModels,
  existingModelIdsOn,
  initialPickerState,
  pickProviderModels,
  providerModelPickerReducer,
} from '@/settings/models/model-form-rules'
import { imageSupportFromCatalogRow } from '@shared/model-catalog'
import { orgModelWireOf, type OrgModel } from '@shared/org-models'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { providerTestFailureMessage } from '../org-connections/org-connection-test-copy'
import { useAdminOrgProviderConnections } from '../org-connections/use-admin-org-provider-connections'
import { orgModelCatalogQuery } from './use-admin-org-models'

/**
 * The add-models panel's state for the org: the member's picker, over the org's live, enabled
 * connections that can hold a model. The catalog is read on the server with the connection's stored
 * key, and the models the connection already has show as added.
 */
export const useOrgAddModels = ({ models, onClose }: { models: OrgModel[]; onClose: () => void }) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [state, dispatch] = useReducer(providerModelPickerReducer, initialPickerState)
  const { list: connectionList, items } = useAdminOrgProviderConnections()
  // A deployment connection runs only the built-in models.
  const connections = items.filter(
    (connection) => connection.origin === 'admin' && connection.enabled && orgModelWireOf(connection.provider),
  )
  const selectedConnection = connections.find(({ id }) => id === state.connectionId)
  const canLoad = Boolean(selectedConnection)
  const catalog = useQuery({ ...orgModelCatalogQuery(api, state.connectionId), enabled: canLoad })
  const catalogModels: AvailableModel[] = catalog.data?.ok
    ? catalog.data.items.map(({ id, name, supportsImages }) => ({ id, name, supports_images: supportsImages }))
    : []
  const existingIds = existingModelIdsOn(models, state.connectionId)
  const search = useDeferredValue(state.search.trim().toLocaleLowerCase())
  const { visibleModels, selectedModels } = pickProviderModels({
    picker: state,
    catalog: catalogModels,
    existingIds,
    search,
  })
  const create = useMutation({
    mutationFn: (toAdd: AvailableModel[]) =>
      api.orgModels.create({
        providerConnectionId: state.connectionId,
        models: toAdd.map((model) => ({
          model: model.id,
          name: getModelDisplayName(model),
          imageSupport: imageSupportFromCatalogRow(model.supports_images) ?? null,
        })),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.list() })
      dispatch({ type: 'reset' })
      onClose()
    },
  })
  const catalogFailure = catalog.data && !catalog.data.ok ? providerTestFailureMessage(i18n, catalog.data.reason) : null
  // A provider's refusal arrives as a reply, not an error, so it counts as one here.
  const canSubmit = canAddProviderModels({
    canLoad,
    selectedCount: selectedModels.length,
    isPending: create.isPending,
    manual: state.manual,
    catalog: { isFetching: catalog.isFetching, isError: catalog.isError || catalog.data?.ok === false },
  })
  const resetForm = () => {
    dispatch({ type: 'reset' })
    create.reset()
  }

  const view: AddProviderModelsState = {
    ...state,
    connections,
    // No device session here: an org connection is connected by being listed.
    connection: selectedConnection && { provider: selectedConnection.provider, connected: true },
    isLoading: connectionList.isLoading,
    canLoad,
    visibleModels,
    existingIds,
    modelsWithoutTools: [],
    isLoadingCatalog: canLoad && catalog.isFetching,
    catalogError: catalog.isError ? i18n._(getAdminErrorMessage(catalog.error)) : catalogFailure,
    // A failed connections read says so, rather than leaving only the picker's "none connected".
    submitError: create.isError
      ? i18n._(getAdminErrorMessage(create.error))
      : connectionList.isError
        ? i18n._(getAdminErrorMessage(connectionList.error))
        : null,
    isPending: create.isPending,
    canSubmit,
    changeConnection: (id) => {
      resetForm()
      dispatch({ type: 'connection', id })
    },
    toggleModel: (id) => dispatch({ type: 'toggle', id }),
    setSearch: (value) => dispatch({ type: 'search', value }),
    setManual: (value) => dispatch({ type: 'manual', value }),
    setManualId: (value) => dispatch({ type: 'manualId', value }),
    refresh: () => void catalog.refetch(),
    submit: () => {
      if (canSubmit) {
        create.mutate(selectedModels)
      }
    },
    onCancel: () => {
      resetForm()
      onClose()
    },
  }
  return view
}
