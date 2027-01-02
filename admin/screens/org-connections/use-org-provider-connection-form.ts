/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { ProviderDefinition } from '@/providers/registry'
import type { ProviderConnectionTest } from '@/settings/connections/provider-connection-form'
import {
  type ProviderConnectionFormState,
  useProviderConnectionFields,
} from '@/settings/connections/use-provider-connection-form'
import {
  orgConnectionTakesNoKey,
  type OrgAdminCreatableProviderType,
  type OrgProviderConnection,
} from '@shared/org-connections'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { providerTestMutationOutcome } from './org-connection-test-copy'

type Options = {
  definition: ProviderDefinition<OrgAdminCreatableProviderType>
  /** The connection an edit opens with; none to create one. */
  connection?: OrgProviderConnection
  onSaved: (id: string) => void
  /** Called on every field change, so the page can guard the draft. */
  onDirty: () => void
}

/**
 * The org provider connection form: the shared field state, saved to the admin API. A key goes in
 * only when typed, and a test runs on the server, with the typed key or, for a saved connection,
 * its stored one. A new key carries the URL the form opened with, so the server refuses it if another
 * admin repointed the connection meanwhile. An edit sends only what changed from the connection as the form opened with it,
 * so a refetch that brings another admin's edit mid-way never sends that edit back.
 */
export const useOrgProviderConnectionForm = ({ definition, connection, onSaved, onDirty }: Options) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [opened] = useState(connection)
  const keyOptional = orgConnectionTakesNoKey({ provider: definition.id })
  const fields = useProviderConnectionFields({
    definition,
    connection: opened && { name: opened.name, url: opened.url, authMethod: 'api_key' },
    mode: opened ? 'edit' : 'connect',
    keyOptional,
  })
  const takesUrl = definition.requiresUrl
  const name = fields.name.trim()
  const url = fields.url.trim()
  const apiKey = fields.apiKey.trim() || undefined

  const save = useMutation({
    mutationFn: () =>
      opened
        ? api.orgConnections.update(opened.id, {
            name: name === opened.name ? undefined : name,
            url: takesUrl && fields.urlChanged ? url : undefined,
            expectedUrl: apiKey ? opened.url : undefined,
            apiKey,
          })
        : api.orgConnections.create({ provider: definition.id, name, url: takesUrl ? url : undefined, apiKey }),
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all })
      // A new key or URL lists other models: no catalog read with the old one stays.
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.catalogs })
      onSaved(saved.id)
    },
  })
  const test = useMutation({
    mutationFn: () =>
      api.orgConnections.test({
        provider: definition.id,
        url: takesUrl ? url : undefined,
        apiKey,
        // Sent with a typed key too: the server tests an unchanged saved URL with the rules it was saved under.
        connectionId: opened?.id,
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
  const testOutcome = providerTestMutationOutcome(i18n, test, definition.id === 'custom')
  const connectionTest: ProviderConnectionTest = {
    run: () => test.mutate(),
    isTesting: test.isPending,
    result: testOutcome,
  }
  return { state, test: connectionTest }
}
