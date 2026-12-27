/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { DetailPanel } from '@/components/detail-panel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { RemovedOrgConnection } from '@shared/org-connections'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { providerConnectionItemId } from './org-connection-ids'
import { useOrgAddBackForm } from './use-org-add-back-form'

/** The form that adds back a removed deployment connection with a new key. */
export const OrgAddBackPanel = ({ page, removed }: { page: ResourcePageState; removed: RemovedOrgConnection }) => {
  const { t } = useLingui()
  const { name } = removed
  const form = useOrgAddBackForm({
    removed,
    onSaved: (id) => page.select(providerConnectionItemId(id)),
    onDirty: () => page.patch({ dirty: true }),
  })
  return (
    <DetailPanel title={t`Add back ${name}`} onClose={page.close}>
      <p className="text-sm text-muted-foreground">
        {removed.provider === 'haystack' ? (
          <Trans>Its pipelines return with it. The key is optional.</Trans>
        ) : (
          <Trans>Its models and pipelines return with it. Enter a key to use.</Trans>
        )}
      </p>
      <div className="flex flex-col gap-2">
        <Label htmlFor="add-back-url">
          <Trans>Server URL</Trans>
        </Label>
        <Input id="add-back-url" value={removed.url} readOnly disabled />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="add-back-key">
          <Trans>API key</Trans>
        </Label>
        <Input
          id="add-back-key"
          type="password"
          autoComplete="off"
          value={form.apiKey}
          onChange={(event) => form.setApiKey(event.target.value)}
        />
      </div>
      {form.error && <p className="text-sm text-destructive">{form.error}</p>}
      <Button onClick={form.submit} disabled={form.busy}>
        <Trans>Add back</Trans>
      </Button>
    </DetailPanel>
  )
}
