/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import type { OrgAgentPrices, OrgDeploymentAgent } from '@shared/org-agents'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { agentPriceChange, priceFieldsOf } from '../org-models/org-model-pricing'

/**
 * The fields of one pipeline's price dialog. The dialog mounts afresh for each open, so the fields start
 * from the pipeline's price at that moment and nothing syncs them afterwards: a later refresh of the list
 * never rewrites what the admin is typing. Save sends only `prices`, writes the answer into that
 * pipeline's cached row, which shows the new price even if the refetch after it fails. `onSaved` runs only while
 * this dialog is still mounted, so a save that lands after a Cancel never closes a dialog opened since.
 */
export const usePipelinePricesState = (pipeline: OrgDeploymentAgent, onSaved: () => void) => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [opened] = useState(() => priceFieldsOf(pipeline.prices))
  const [fields, setFields] = useState(opened)
  const { prices, isInvalid } = agentPriceChange(fields, opened)

  const isSubmitting = useRef(false)

  const save = useMutation({
    mutationFn: (next: OrgAgentPrices) => api.orgDeploymentAgents.update(pipeline.id, { prices: next }),
    onSuccess: (updated) => {
      queryClient.setQueryData<OrgDeploymentAgent[]>(adminQueryKeys.orgDeploymentAgents, (list) =>
        list?.map((item) => (item.id === pipeline.id ? { ...item, prices: updated.prices } : item)),
      )
      return queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgDeploymentAgents })
    },
  })

  return {
    fields,
    setFields,
    isInvalid,
    /** Something valid and different from what the dialog opened with to send. */
    canSave: prices !== undefined && !save.isPending,
    save: () => {
      // The claim is synchronous: a second click before React re-renders the disabled button is dropped.
      if (!prices || isSubmitting.current) {
        return
      }
      isSubmitting.current = true
      save.mutate(prices, {
        onSuccess: onSaved,
        onSettled: () => {
          isSubmitting.current = false
        },
      })
    },
    isSaving: save.isPending,
    error: save.error,
  }
}
