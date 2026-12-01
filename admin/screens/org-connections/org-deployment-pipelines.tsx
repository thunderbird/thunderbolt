/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { DetailDivider, DetailSectionTitle } from '@/components/detail-panel'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { InlineError } from '../../components/inline-error'
import { useOrgDeploymentPipelines } from './use-org-deployment-pipelines'

/**
 * The Haystack connection's pipelines, one switch each. Nothing renders until the list arrives, so no switch
 * shows on before its state is known, nor for a connection with no pipelines.
 */
export const OrgDeploymentPipelines = () => {
  const { list, toggle } = useOrgDeploymentPipelines()
  if (!list.data) {
    return <InlineError error={list.error} />
  }
  if (list.data.length === 0) {
    return null
  }
  return (
    <>
      <DetailDivider />
      <div className="flex shrink-0 flex-col gap-3">
        <DetailSectionTitle>
          <Trans>Pipelines</Trans>
        </DetailSectionTitle>
        {list.data.map((pipeline) => (
          <div key={pipeline.id} className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-1">
              <Label htmlFor={`pipeline-${pipeline.id}`}>{pipeline.name}</Label>
              {pipeline.description && (
                <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{pipeline.description}</p>
              )}
              {!pipeline.allowedByEnv && (
                <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
                  <Trans>
                    Hidden by the deployment's <code>ENABLED_AGENTS</code>.
                  </Trans>
                </p>
              )}
            </div>
            <Switch
              id={`pipeline-${pipeline.id}`}
              checked={pipeline.enabled}
              disabled={toggle.isPending}
              onCheckedChange={(enabled) => toggle.mutate({ id: pipeline.id, enabled })}
            />
          </div>
        ))}
        <InlineError error={toggle.error} />
      </div>
    </>
  )
}
