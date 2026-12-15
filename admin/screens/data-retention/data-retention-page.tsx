/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Cloud, HardDrive, Info } from 'lucide-react'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { InlineError } from '../../components/inline-error'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { AdminPage } from '../../components/admin-page'
import { useDataRetentionPageState } from './use-data-retention-page-state'

export const DataRetentionPage = () => {
  const { t } = useLingui()
  const { enabled, requested, setRequested, policy, save, reloadRequired, confirm, cancel } =
    useDataRetentionPageState()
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
            {reloadRequired && (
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
            onCheckedChange={setRequested}
            disabled={enabled === undefined || save.isPending}
          />
        </div>
        {policy.isError && (
          <div className="flex items-center justify-between gap-2">
            <InlineError error={policy.error} />
            <Button variant="outline" size="sm" onClick={() => void policy.refetch()}>
              <Trans>Retry</Trans>
            </Button>
          </div>
        )}
      </section>
      <ConfirmActionDialog
        open={requested !== null}
        title={requested ? t`Prevent on-device data retention?` : t`Allow on-device data retention?`}
        description={
          <>
            {requested ? (
              <Trans>
                After reload, devices will keep the chat database in memory. This won’t delete existing local copies.
                Ask members to finish syncing before they reload.
              </Trans>
            ) : (
              <Trans>
                After reload, devices can download and store the full chat history for offline use. This won’t delete
                any data already on those devices.
              </Trans>
            )}
            <InlineError error={save.error} className="mt-2" />
          </>
        }
        confirmLabel={requested ? t`Prevent retention` : t`Allow retention`}
        confirmVariant="default"
        isPending={save.isPending}
        onConfirm={confirm}
        onCancel={cancel}
      />
    </AdminPage>
  )
}
