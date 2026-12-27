/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { ProviderConnectionTest } from '@/settings/connections/provider-connection-form'
import {
  type ProviderConnectionFormState,
  useProviderConnectionFields,
} from '@/settings/connections/use-provider-connection-form'
import {
  isOrgCreatableProvider,
  isOrgDeploymentUrlProvider,
  orgConnectionTakesNoKey,
  type OrgProviderConnection,
} from '@shared/org-connections'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { providerTestMutationOutcome } from './org-connection-test-copy'
import { getOrgProviderDefinition } from './org-provider-definitions'

type Options = {
  /** The deployment connection the edit opens with. */
  connection: OrgProviderConnection
  onSaved: (id: string) => void
  /** Called on every field change, so the page can guard the draft. */
  onDirty: () => void
}

/**
 * The edit form of a deployment connection: its key, and its URL where the env gave one. The name is the
 * deployment's and never sent. A save sends only what changed from the connection as the form opened with it.
 * Only the providers admins can create (Anthropic, Fireworks) have a test.
 */
export const useOrgDeploymentConnectionForm = ({ connection, onSaved, onDirty }: Options) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [opened] = useState(connection)
  const takesUrl = isOrgDeploymentUrlProvider(opened.provider)
  const definition = { ...getOrgProviderDefinition(opened.provider), requiresUrl: takesUrl }
  const fields = useProviderConnectionFields({
    definition,
    connection: { name: opened.name, url: opened.url, authMethod: 'api_key' },
    mode: 'edit',
    // The server asks for a key with a new URL only when one is stored: a keyless Haystack row can move.
    keyOptional: orgConnectionTakesNoKey(opened) && !opened.credential.set,
  })
  const url = fields.url.trim()
  const apiKey = fields.apiKey.trim() || undefined
  const sentUrl = takesUrl && fields.urlChanged ? url : undefined

  const save = useMutation({
    mutationFn: () =>
      api.orgConnections.update(opened.id, { url: sentUrl, apiKey, expectedUrl: apiKey ? opened.url : undefined }),
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all })
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.catalogs })
      onSaved(saved.id)
    },
  })
  const testProvider = isOrgCreatableProvider(opened.provider) ? opened.provider : undefined
  const test = useMutation({
    mutationFn: (provider: NonNullable<typeof testProvider>) =>
      api.orgConnections.test({
        provider,
        connectionId: opened.id,
        url: sentUrl,
        apiKey,
        expectedUrl: apiKey ? opened.url : undefined,
      }),
  })

  const state: ProviderConnectionFormState = {
    ...fields,
    dispatch: (action) => {
      fields.dispatch(action)
      test.reset()
      onDirty()
    },
    definition,
    busy: save.isPending,
    submit: () => {
      if (fields.valid && !save.isPending) {
        save.mutate()
      }
    },
    error: save.error ? i18n._(getAdminErrorMessage(save.error)) : null,
  }
  const connectionTest: ProviderConnectionTest | undefined = testProvider
    ? {
        run: () => test.mutate(testProvider),
        isTesting: test.isPending,
        result: providerTestMutationOutcome(i18n, test, false),
      }
    : undefined
  return { state, test: connectionTest }
}
