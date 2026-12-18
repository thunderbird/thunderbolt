/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { RemovedOrgConnection } from '@shared/org-connections'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

type Options = {
  removed: RemovedOrgConnection
  onSaved: (id: string) => void
  onDirty: () => void
}

/** Adds back a removed deployment connection: the server restores that row by id and binds the typed key. */
export const useOrgAddBackForm = ({ removed, onSaved, onDirty }: Options) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [apiKey, setApiKey] = useState('')
  const save = useMutation({
    mutationFn: () =>
      api.orgConnections.create({
        provider: removed.provider,
        name: removed.name,
        restoreId: removed.id,
        apiKey: apiKey.trim() || undefined,
      }),
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all })
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgModels.catalogs })
      onSaved(saved.id)
    },
  })
  return {
    apiKey,
    setApiKey: (value: string) => {
      setApiKey(value)
      onDirty()
    },
    busy: save.isPending,
    submit: () => !save.isPending && save.mutate(),
    error: save.error ? i18n._(getAdminErrorMessage(save.error)) : null,
  }
}
