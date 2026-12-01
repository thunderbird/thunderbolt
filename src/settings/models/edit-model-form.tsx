/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { Link } from 'react-router'

import type { Model } from '@/types'
import { EditModelFormView } from './edit-model-form-view'
import { providerRequiresUrl } from './model-policy'
import { useEditModelFormState, type EditModelSubmission } from './use-edit-model-form-state'

export type { EditModelSubmission } from './use-edit-model-form-state'

type EditModelFormProps = {
  model: Model
  onCancel: () => void
  onSubmit: (values: EditModelSubmission) => void
  isPending: boolean
  submitError: string | null
}

/** The member's model edit form: the shared view driven by useEditModelFormState. */
export const EditModelForm = ({ model, onCancel, onSubmit, isPending, submitError }: EditModelFormProps) => {
  const state = useEditModelFormState(model)

  return (
    <EditModelFormView
      state={state}
      test={{
        provider: model.provider,
        apiKey: state.effectiveApiKey,
        hasOAuth: Boolean(model.providerConnectionId || model.oauthProvider),
      }}
      credentials={{
        showUrl: !model.providerConnectionId && providerRequiresUrl(model.provider),
        showApiKey: !model.providerConnectionId && model.provider !== 'thunderbolt' && !model.oauthProvider,
        hasStoredApiKey: state.hasStoredApiKey,
        isStoredApiKeyLeftBehind: state.isStoredApiKeyLeftBehind,
        apiKeyEdit: state.apiKeyEdit,
        changeUrl: state.changeUrl,
        changeApiKey: state.changeApiKey,
        toggleClearApiKey: state.toggleClearApiKey,
      }}
      connectionLink={
        model.providerConnectionId && (
          <Link
            to="/settings/connections"
            state={{ providerConnectionId: model.providerConnectionId }}
            className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
          >
            <Trans>Manage provider connection</Trans>
          </Link>
        )
      }
      showToolsSwitch={model.provider !== 'thunderbolt'}
      onCancel={onCancel}
      onSubmit={(values) => onSubmit(state.submissionFor(values))}
      isPending={isPending}
      submitError={submitError}
    />
  )
}
