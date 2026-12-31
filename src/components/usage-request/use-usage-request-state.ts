/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useHttpClient } from '@/contexts'
import { HttpError } from '@/lib/http'
import { getUsageRequestStatus, requestMoreUsage } from '@/org/usage-request'
import { memberUsageQueryKey } from '@/org/use-member-usage'
import type { UsageRequestStatus } from '@shared/usage-limits'
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

/** Share eligibility and in-flight submissions between the account menu and chat. */
export const useUsageRequestState = (cloudUrl: string, userId: string, reached: boolean) => {
  const httpClient = useHttpClient()
  const client = useQueryClient()
  const usageKey = [...memberUsageQueryKey, cloudUrl, userId]
  const queryKey = [...usageKey, 'request']
  const status = useQuery({
    queryKey,
    enabled: reached,
    queryFn: () => getUsageRequestStatus(httpClient),
    retry: false,
  })
  const sending = useIsMutating({ mutationKey: queryKey }) > 0
  const request = useMutation({
    mutationKey: queryKey,
    mutationFn: () => requestMoreUsage(httpClient),
    // Sent now or failed now: a request paused offline could resume under another account's client.
    networkMode: 'always',
    onSuccess: () => {
      client.setQueryData<UsageRequestStatus>(queryKey, { status: 'pending' })
      void client.invalidateQueries({ queryKey: usageKey })
    },
    onError: (error) => {
      if (!(error instanceof HttpError)) {
        return
      }
      if ([403, 404, 409].includes(error.response.status)) {
        client.setQueryData<UsageRequestStatus>(queryKey, { status: 'unavailable' })
      }
      if (error.response.status === 409) {
        void client.invalidateQueries({ queryKey: usageKey })
      }
    },
  })

  const belowLimit = request.error instanceof HttpError && request.error.response.status === 409
  // A failed refetch keeps a sent request shown as sent, unless the server says this member can't ask at all.
  const refused = status.error instanceof HttpError && [403, 404].includes(status.error.response.status)
  const known = status.isSuccess || (status.data?.status === 'pending' && !refused)
  return {
    status: reached && known && status.data ? status.data.status : 'unavailable',
    sending,
    send: request.mutate,
    failed: request.isError && !belowLimit,
    belowLimit,
  }
}
