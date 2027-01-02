/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useDeferredValue, useReducer } from 'react'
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
import { isOrgModelProvider } from '@shared/org-connections'
import type { OrgModel, OrgModelVisibility } from '@shared/org-models'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { providerTestFailureMessage } from '../org-connections/org-connection-test-copy'
import { useAdminOrgProviderConnections } from '../org-connections/use-admin-org-provider-connections'
import {
  defaultOrgModelVisibility,
  emptyPriceFields,
  priceChange,
  priceFieldsOf,
  type PriceFields,
} from './org-model-pricing'
import { orgModelCatalogQuery } from './use-admin-org-models'

type Options = {
  models: OrgModel[]
  /** Close the panel, which asks first when there are picks to lose. */
  onClose: () => void
  /** The admin picked or typed something a close would lose. */
  onDirty: () => void
  /** The models were added: close without asking. */
  onAdded: () => void
}

type ExtrasState = { visibility: OrgModelVisibility; edits: Record<string, Partial<PriceFields>> }

type ExtrasAction =
  | { type: 'visibility'; value: OrgModelVisibility }
  | { type: 'price'; modelId: string; field: keyof PriceFields; value: string }
  | { type: 'reset' }

const initialExtras: ExtrasState = { visibility: defaultOrgModelVisibility, edits: {} }

const extrasReducer = (state: ExtrasState, action: ExtrasAction): ExtrasState => {
  switch (action.type) {
    case 'visibility':
      return { ...state, visibility: action.value }
    case 'price':
      return {
        ...state,
        edits: { ...state.edits, [action.modelId]: { ...state.edits[action.modelId], [action.field]: action.value } },
      }
    case 'reset':
      return initialExtras
  }
}

/**
 * The add-models panel's state for the org: the member's picker, over the org's live, enabled
 * connections that can hold a model. The catalog is read on the server with the connection's stored
 * key, and the models the connection already has show as added. Each model picked carries its prices,
 * prefilled from the provider's price rows, else from the prices its catalog lists, and the context window
 * the catalog lists. One visibility covers the batch. Prices go with a model only when it has no price row or
 * a field changed; visibility only when it is not the default.
 */
export const useOrgAddModels = ({ models, onClose, onDirty, onAdded }: Options) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [state, dispatch] = useReducer(providerModelPickerReducer, initialPickerState)
  const [extras, dispatchExtras] = useReducer(extrasReducer, initialExtras)
  const { list: connectionList, items } = useAdminOrgProviderConnections()
  const connections = items.filter((connection) => connection.enabled && isOrgModelProvider(connection.provider))
  const selectedConnection = connections.find(({ id }) => id === state.connectionId)
  const canLoad = Boolean(selectedConnection)
  const catalog = useQuery({ ...orgModelCatalogQuery(api, state.connectionId), enabled: canLoad })
  const catalogItems = catalog.data?.ok ? catalog.data.items : []
  const catalogModels: AvailableModel[] = catalogItems.map(({ id, name, supportsImages }) => ({
    id,
    name,
    supports_images: supportsImages,
  }))
  const priceRows = useQuery({
    queryKey: adminQueryKeys.orgModels.prices(state.connectionId),
    queryFn: async () => (await api.orgModels.prices(state.connectionId)).items,
    enabled: canLoad,
  })
  const storedPrices = new Map(priceRows.data?.map(({ model, ...prices }) => [model, priceFieldsOf(prices)]))
  const listed = new Map(catalogItems.map((item) => [item.id, item]))
  const existingIds = existingModelIdsOn(models, state.connectionId)
  const search = useDeferredValue(state.search.trim().toLocaleLowerCase())
  const { visibleModels, selectedModels } = pickProviderModels({
    picker: state,
    catalog: catalogModels,
    existingIds,
    search,
  })
  const pricing = selectedModels.map((model) => {
    const stored = storedPrices.get(model.id) ?? null
    const listedPrices = listed.get(model.id)?.prices
    const prefill = stored ?? (listedPrices ? priceFieldsOf(listedPrices) : emptyPriceFields)
    const fields = { ...prefill, ...extras.edits[model.id] }
    return { id: model.id, name: getModelDisplayName(model), fields, ...priceChange(fields, stored) }
  })
  const create = useMutation({
    mutationFn: () =>
      api.orgModels.create({
        providerConnectionId: state.connectionId,
        models: selectedModels.map((model, index) => ({
          model: model.id,
          name: getModelDisplayName(model),
          imageSupport: imageSupportFromCatalogRow(model.supports_images) ?? null,
          contextWindow: listed.get(model.id)?.contextWindow,
          ...(pricing[index].prices && { prices: pricing[index].prices }),
          ...(extras.visibility !== defaultOrgModelVisibility && { visibility: extras.visibility }),
        })),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.all })
      onAdded()
    },
  })
  const catalogFailure = catalog.data && !catalog.data.ok ? providerTestFailureMessage(i18n, catalog.data.reason) : null
  // A provider's refusal arrives as a reply, not an error, so it counts as one here.
  const canSubmit =
    priceRows.isSuccess &&
    pricing.every(({ isInvalid }) => !isInvalid) &&
    canAddProviderModels({
      canLoad,
      selectedCount: selectedModels.length,
      isPending: create.isPending,
      manual: state.manual,
      catalog: { isFetching: catalog.isFetching, isError: catalog.isError || catalog.data?.ok === false },
    })
  const resetForm = () => {
    dispatch({ type: 'reset' })
    dispatchExtras({ type: 'reset' })
    create.reset()
  }

  const view = {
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
        : priceRows.isError
          ? i18n._(getAdminErrorMessage(priceRows.error))
          : null,
    isPending: create.isPending,
    canSubmit,
    changeConnection: (id: string) => {
      resetForm()
      dispatch({ type: 'connection', id })
    },
    toggleModel: (id: string) => {
      dispatch({ type: 'toggle', id })
      onDirty()
    },
    setSearch: (value: string) => dispatch({ type: 'search', value }),
    setManual: (value: boolean) => dispatch({ type: 'manual', value }),
    setManualId: (value: string) => {
      dispatch({ type: 'manualId', value })
      onDirty()
    },
    refresh: () => void catalog.refetch(),
    submit: () => {
      if (canSubmit) {
        create.mutate()
      }
    },
    onCancel: onClose,
    visibility: extras.visibility,
    setVisibility: (value: OrgModelVisibility) => {
      dispatchExtras({ type: 'visibility', value })
      onDirty()
    },
    /** The picked models' price fields, typed over what the provider's price rows prefill. */
    priceFields: pricing.map(({ id, name, fields, isInvalid }) => ({ id, name, fields, isInvalid })),
    setPrice: (modelId: string, field: keyof PriceFields, value: string) => {
      dispatchExtras({ type: 'price', modelId, field, value })
      onDirty()
    },
  }
  return view
}
