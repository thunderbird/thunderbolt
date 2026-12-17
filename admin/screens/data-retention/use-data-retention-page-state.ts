/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { usesCloudStorage } from '@/db/powersync/sync-state'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'

/** Hold the proposed policy until the administrator confirms it and the server records it. */
export const useDataRetentionPageState = () => {
  const { storage } = useAdminApi()
  const client = useQueryClient()
  const queryKey = adminQueryKeys.storage
  const policy = useQuery({ queryKey, queryFn: storage.get })
  const [requested, setRequested] = useState<boolean | null>(null)
  const save = useMutation({
    mutationFn: storage.update,
    onSuccess: (data) => {
      client.setQueryData(queryKey, data)
      setRequested(null)
    },
  })
  const enabled = policy.data?.cloudStorage
  return {
    enabled,
    requested,
    setRequested,
    policy,
    save,
    reloadRequired: enabled !== undefined && enabled !== usesCloudStorage(),
    confirm: () => {
      if (requested !== null) {
        save.mutate(requested)
      }
    },
    cancel: () => {
      if (!save.isPending) {
        setRequested(null)
        save.reset()
      }
    },
  }
}
