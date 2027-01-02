/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useReducer, useState } from 'react'
import { useForm } from 'react-hook-form'
import type { EditModelFormFields, EditModelFormViewState } from '@/settings/models/edit-model-form-view'
import { isCustomModelChoice, modelComboboxItems, modelFormFieldsSchema } from '@/settings/models/model-form-rules'
import type { OrgModel, OrgModelVisibility, UpdateOrgModelBody } from '@shared/org-models'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { providerTestFailureMessage } from '../org-connections/org-connection-test-copy'
import { priceChange, priceFieldsOf, samePrices, type PriceFields } from './org-model-pricing'
import { orgModelCatalogQuery } from './use-admin-org-models'
import { useOrgModelTest } from './use-org-model-test'

/** The visibility and prices the form holds beside the member's fields. */
export type OrgModelExtras = { visibility: OrgModelVisibility; prices: PriceFields }

type ExtrasAction =
  | { type: 'visibility'; value: OrgModelVisibility }
  | { type: 'price'; field: keyof PriceFields; value: string }

const extrasReducer = (state: OrgModelExtras, action: ExtrasAction): OrgModelExtras =>
  action.type === 'visibility'
    ? { ...state, visibility: action.value }
    : { ...state, prices: { ...state.prices, [action.field]: action.value } }

type PickerState = { isCustomModel: boolean; catalogWanted: boolean }

type PickerAction = { type: 'catalogWanted' } | { type: 'customModel'; value: boolean }

const pickerReducer = (state: PickerState, action: PickerAction): PickerState =>
  action.type === 'catalogWanted' ? { ...state, catalogWanted: true } : { ...state, isCustomModel: action.value }

const openedExtras = (model: OrgModel): OrgModelExtras => ({
  visibility: model.visibility,
  prices: priceFieldsOf(model.prices),
})

const extrasChanged = (opened: OrgModel, extras: OrgModelExtras) =>
  extras.visibility !== opened.visibility || !samePrices(extras.prices, priceFieldsOf(opened.prices))

/**
 * The fields that differ from the model the form opened with, so a save never sends back an edit
 * another admin made meanwhile to a field this one left alone. Empty for no change. Prices go only when a
 * price field was edited: a new model id never inherits the old id's prices, and the server asks for
 * prices when the new id has none.
 */
export const changedOrgModelFields = (
  opened: OrgModel,
  values: EditModelFormFields,
  extras: OrgModelExtras = openedExtras(opened),
): UpdateOrgModelBody => {
  const name = values.name.trim()
  const model = values.model.trim()
  const { prices } = priceChange(extras.prices, priceFieldsOf(opened.prices))
  return {
    ...(name !== opened.name && { name }),
    ...(model !== opened.model && { model }),
    ...(values.supportsTools !== opened.toolUsage && { toolUsage: values.supportsTools }),
    ...(extras.visibility !== opened.visibility && { visibility: extras.visibility }),
    ...(prices && { prices }),
  }
}

/**
 * The edit form of an org model, in the shape the member's form view reads. The catalog and the test
 * run on the server with the connection's stored key; a test that finds no tool support turns tools
 * off, as the member's form does. The form and the save's diff both keep the model as it was when
 * the form opened, whatever a refetch brings meanwhile.
 */
export const useOrgModelEditState = ({
  model,
  onSaved,
  onDirtyChange,
}: {
  model: OrgModel
  onSaved: () => void
  /** Called as the form becomes dirty or clean, so the page can guard the draft. */
  onDirtyChange: (dirty: boolean) => void
}) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [opened] = useState(model)
  const form = useForm<EditModelFormFields>({
    resolver: zodResolver(modelFormFieldsSchema(i18n)),
    defaultValues: { name: opened.name, model: opened.model, url: '', apiKey: '', supportsTools: opened.toolUsage },
  })
  const [extras, dispatchExtras] = useReducer(extrasReducer, opened, openedExtras)
  const isExtrasChanged = extrasChanged(opened, extras)
  const reportFormDirty = useEffectEvent((isDirty: boolean) => onDirtyChange(isDirty || isExtrasChanged))
  useEffect(
    () =>
      form.subscribe({ formState: { isDirty: true }, callback: ({ isDirty }) => reportFormDirty(Boolean(isDirty)) }),
    [form],
  )
  const changeExtras = (action: ExtrasAction) => {
    dispatchExtras(action)
    const next = extrasReducer(extras, action)
    onDirtyChange(form.formState.isDirty || extrasChanged(opened, next))
  }
  const isPriceInvalid = priceChange(extras.prices, priceFieldsOf(opened.prices)).isInvalid
  const watchedModel = form.watch('model')
  // `catalogWanted`: read once the model picker opens, then cached with the add panel's: each read calls the provider.
  const [{ isCustomModel, catalogWanted }, dispatchPicker] = useReducer(pickerReducer, {
    isCustomModel: false,
    catalogWanted: false,
  })
  const connectionId = opened.providerConnectionId ?? ''
  const catalog = useQuery({
    ...orgModelCatalogQuery(api, connectionId),
    enabled: catalogWanted && Boolean(connectionId),
  })
  const modelItems = modelComboboxItems(i18n, catalog.data?.ok ? catalog.data.items : [], opened.model)
  const test = useOrgModelTest(connectionId)
  // A changed model id must pass a test before the save, as the member's form requires.
  const modelChanged = watchedModel.trim() !== opened.model
  const testPassedForModel = test.connection.status === 'success' && test.testedModel === watchedModel.trim()

  const save = useMutation({
    mutationFn: async (values: EditModelFormFields) => {
      const patch = changedOrgModelFields(opened, values, extras)
      if (Object.keys(patch).length > 0) {
        await api.orgModels.update(opened.id, patch)
        await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.all })
      }
    },
    onSuccess: onSaved,
  })

  const state: EditModelFormViewState = {
    form,
    watchedModel,
    modelItems,
    isCustomModel,
    isLoadingCatalog: catalog.isFetching,
    catalogError: catalog.isError
      ? i18n._(getAdminErrorMessage(catalog.error))
      : catalog.data && !catalog.data.ok
        ? providerTestFailureMessage(i18n, catalog.data.reason)
        : null,
    loadCatalog: () => {
      dispatchPicker({ type: 'catalogWanted' })
      // A catalog that failed is read again each time the picker opens, as the member's form does.
      if (catalog.isError || catalog.data?.ok === false) {
        void catalog.refetch()
      }
    },
    selectModel: (id) => {
      dispatchPicker({ type: 'customModel', value: isCustomModelChoice(id) })
      if (!isCustomModelChoice(id)) {
        form.setValue('model', id, { shouldValidate: true, shouldDirty: true })
        test.reset()
      }
    },
    connection: test.connection,
    testConnection: () =>
      test.run(watchedModel, (result, testedModel) => {
        // Only the answer for the model still in the form moves the switch.
        if (result.ok && form.getValues('model').trim() === testedModel) {
          form.setValue('supportsTools', result.toolSupport === 'supported', { shouldDirty: true })
        }
      }),
    changeSupportsTools: (checked) => form.setValue('supportsTools', checked, { shouldDirty: true }),
    isSaveDisabled:
      (!form.formState.isDirty && !isExtrasChanged) || isPriceInvalid || (modelChanged && !testPassedForModel),
  }

  return {
    state,
    extras,
    isPriceInvalid,
    setVisibility: (value: OrgModelVisibility) => changeExtras({ type: 'visibility', value }),
    setPrice: (field: keyof PriceFields, value: string) => changeExtras({ type: 'price', field, value }),
    /** The model id is the upstream id of a Tinfoil model, which the device already holds as its slug. */
    isModelLocked: opened.provider === 'tinfoil',
    submit: (values: EditModelFormFields) => save.mutate(values),
    isPending: save.isPending,
    submitError: save.error ? i18n._(getAdminErrorMessage(save.error)) : null,
  }
}
