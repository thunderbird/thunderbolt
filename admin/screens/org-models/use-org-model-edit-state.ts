/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useState } from 'react'
import { useForm } from 'react-hook-form'
import type { EditModelFormFields, EditModelFormViewState } from '@/settings/models/edit-model-form-view'
import { isCustomModelChoice, modelComboboxItems, modelFormFieldsSchema } from '@/settings/models/model-form-rules'
import type { OrgModel, UpdateOrgModelBody } from '@shared/org-models'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { providerTestFailureMessage } from '../org-connections/org-connection-test-copy'
import { orgModelCatalogQuery } from './use-admin-org-models'
import { useOrgModelTest } from './use-org-model-test'

/**
 * The fields that differ from the model the form opened with, so a save never sends back an edit
 * another admin made meanwhile to a field this one left alone. Empty for no change.
 */
export const changedOrgModelFields = (opened: OrgModel, values: EditModelFormFields): UpdateOrgModelBody => {
  const name = values.name.trim()
  const model = values.model.trim()
  return {
    ...(name !== opened.name && { name }),
    ...(model !== opened.model && { model }),
    ...(values.supportsTools !== opened.toolUsage && { toolUsage: values.supportsTools }),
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
  const reportDirty = useEffectEvent(onDirtyChange)
  useEffect(
    () => form.subscribe({ formState: { isDirty: true }, callback: ({ isDirty }) => reportDirty(Boolean(isDirty)) }),
    [form],
  )
  const watchedModel = form.watch('model')
  const [isCustomModel, setIsCustomModel] = useState(false)
  // Read once the model picker opens, then cached with the add panel's: each read calls the provider.
  const [catalogWanted, setCatalogWanted] = useState(false)
  const catalog = useQuery({ ...orgModelCatalogQuery(api, opened.providerConnectionId), enabled: catalogWanted })
  const modelItems = modelComboboxItems(i18n, catalog.data?.ok ? catalog.data.items : [], opened.model)
  const test = useOrgModelTest(opened.providerConnectionId)
  // A changed model id must pass a test before the save, as the member's form requires.
  const modelChanged = watchedModel.trim() !== opened.model
  const testPassedForModel = test.connection.status === 'success' && test.testedModel === watchedModel.trim()

  const save = useMutation({
    mutationFn: async (values: EditModelFormFields) => {
      const patch = changedOrgModelFields(opened, values)
      if (Object.keys(patch).length > 0) {
        await api.orgModels.update(opened.id, patch)
        await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.list() })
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
      setCatalogWanted(true)
      // A catalog that failed is read again each time the picker opens, as the member's form does.
      if (catalog.isError || catalog.data?.ok === false) {
        void catalog.refetch()
      }
    },
    selectModel: (id) => {
      setIsCustomModel(isCustomModelChoice(id))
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
    isSaveDisabled: !form.formState.isDirty || (modelChanged && !testPassedForModel),
  }

  return {
    state,
    submit: (values: EditModelFormFields) => save.mutate(values),
    isPending: save.isPending,
    submitError: save.error ? i18n._(getAdminErrorMessage(save.error)) : null,
  }
}
