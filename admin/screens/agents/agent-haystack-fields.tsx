/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import type { OrgHaystackEndpoint } from '@shared/org-agents'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { FormField } from '../../components/form-field'
import { InlineError } from '../../components/inline-error'

/** Same limit as the server's. */
const pipelineFieldMaxLength = 255

/**
 * A pipeline's Haystack workspace connection and its Deepset identifiers. A saved connection that was
 * since removed or turned off stays selected as unavailable until the admin picks another.
 */
export const AgentHaystackFields = ({
  value,
  onChange,
  disabled,
}: {
  value: OrgHaystackEndpoint
  onChange: (update: Partial<OrgHaystackEndpoint>) => void
  disabled: boolean
}) => {
  const { t } = useLingui()
  const api = useAdminApi()
  const connections = useQuery({
    queryKey: adminQueryKeys.orgConnections.list(),
    queryFn: async () => (await api.orgConnections.list()).items,
  })
  const workspaces = (connections.data ?? []).filter(
    (connection) => connection.provider === 'haystack' && connection.origin === 'admin' && connection.enabled,
  )
  const isUnavailable =
    value.connectionId !== '' &&
    connections.isSuccess &&
    !workspaces.some((connection) => connection.id === value.connectionId)

  return (
    <>
      <FormField id="admin-agent-haystack-connection" label={<Trans>Connection</Trans>}>
        <Select
          value={value.connectionId}
          disabled={disabled}
          onValueChange={(connectionId) => onChange({ connectionId })}
        >
          <SelectTrigger id="admin-agent-haystack-connection" className="md:h-9">
            <SelectValue placeholder={t`Choose a Haystack connection`} />
          </SelectTrigger>
          <SelectContent>
            {isUnavailable && (
              <SelectItem value={value.connectionId} disabled>
                {t`Unavailable connection`}
              </SelectItem>
            )}
            {workspaces.map((connection) => (
              <SelectItem key={connection.id} value={connection.id}>
                {connection.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <InlineError error={connections.error} />
      </FormField>
      <FormField id="admin-agent-pipeline-name" label={<Trans>Pipeline name</Trans>}>
        <Input
          id="admin-agent-pipeline-name"
          required
          value={value.pipelineName}
          maxLength={pipelineFieldMaxLength}
          disabled={disabled}
          onChange={(event) => onChange({ pipelineName: event.target.value })}
          className="md:h-9"
        />
      </FormField>
      <FormField id="admin-agent-pipeline-id" label={<Trans>Pipeline ID</Trans>}>
        <Input
          id="admin-agent-pipeline-id"
          required
          value={value.pipelineId}
          maxLength={pipelineFieldMaxLength}
          disabled={disabled}
          onChange={(event) => onChange({ pipelineId: event.target.value })}
          className="md:h-9"
        />
      </FormField>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="admin-agent-pipeline-files" className="text-base text-foreground">
          <Trans>Accepts files</Trans>
        </label>
        <Switch
          id="admin-agent-pipeline-files"
          checked={value.files}
          disabled={disabled}
          onCheckedChange={(files) => onChange({ files })}
        />
      </div>
    </>
  )
}
