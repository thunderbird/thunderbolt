/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Cloud, HardDrive, Info } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { usesCloudStorage } from '@/db/powersync/sync-state'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { AdminPage } from '../../components/admin-page'

export const DataRetentionPage = () => {
  const { t } = useLingui()
  const { storage } = useAdminApi()
  const client = useQueryClient()
  const queryKey = adminQueryKeys.storage
  const policy = useQuery({ queryKey, queryFn: storage.get })
  const save = useMutation({
    mutationFn: storage.update,
    onSuccess: (data) => client.setQueryData(queryKey, data),
  })
  const enabled = policy.data?.cloudStorage
  const Icon = enabled ? Cloud : HardDrive
  return (
    <AdminPage title={t`Data Retention`}>
      <section className="space-y-4 rounded-xl border p-4">
        <div className="flex items-start gap-4">
          <Icon className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
          <div className="flex-1 space-y-1">
            <h2 className="font-medium">
              <Trans>Prevent on-device data retention</Trans>
            </h2>
            <p id="cloud-storage-description" className="text-sm text-muted-foreground">
              <Trans>
                Prevent clients from storing local copies of data by loading them from the central database in-memory
                only.
              </Trans>
            </p>
            {enabled !== undefined && enabled !== usesCloudStorage() && (
              <p role="status" className="flex items-start gap-2 pt-2 text-sm">
                <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <Trans>Changes will take effect after the page reloads.</Trans>
              </p>
            )}
          </div>
          <Switch
            aria-label={t`Prevent on-device data retention`}
            aria-describedby="cloud-storage-description"
            checked={enabled ?? false}
            onCheckedChange={(value) => save.mutate(value)}
            disabled={enabled === undefined || save.isPending}
          />
        </div>
        {(policy.isError || save.isError) && (
          <div role="alert" className="flex items-center justify-between text-sm text-destructive">
            <Trans>Couldn’t update the storage policy.</Trans>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                save.reset()
                void policy.refetch()
              }}
            >
              <Trans>Retry</Trans>
            </Button>
          </div>
        )}
      </section>
    </AdminPage>
  )
}
